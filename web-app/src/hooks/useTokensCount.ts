import { useCallback, useState, useRef, useEffect, useMemo } from 'react'
import { ThreadMessage, ContentType } from '@janhq/core'
import { useServiceHub } from './useServiceHub'
import { useModelProvider } from './useModelProvider'
import { usePrompt } from './usePrompt'
import { useThreads } from './useThreads'
import { useChatSessions } from '@/stores/chat-session-store'
import { removeReasoningContent } from '@/utils/reasoning'
import { isLlamacppProvider } from '@/lib/utils'
import {
  COMPACTION_METADATA_KEY,
  appliedCompaction,
  compactsHistory,
  readThreadCompaction,
} from '@/lib/context-compaction'
import { contextSupport } from '@/lib/context-support'
import {
  summaryBlock,
  type ContextChatMessage,
} from '@/lib/core-context-contract'
import { measureContext } from '@/lib/core-context'
import {
  fetchOllamaLiveContextLength,
  isOllamaProvider,
} from '@/lib/ollama-metadata'
import {
  MESSAGE_TEMPLATE_OVERHEAD_TOKENS,
  estimateTokens,
} from '@/lib/prompt-size'

export interface TokenCountData {
  tokenCount: number
  maxTokens?: number
  /** The window the core or live Ollama `/api/ps` measured the session at, when it did. */
  windowTokens?: number
  percentage?: number
  isNearLimit: boolean
  loading: boolean
  error?: string
}

type InlineFileContent = {
  name?: string
  content: string
}

const getInlineFileContents = (
  metadata: ThreadMessage['metadata']
): InlineFileContent[] => {
  const inlineFileContents = (
    metadata as { inline_file_contents?: unknown }
  )?.inline_file_contents

  if (!Array.isArray(inlineFileContents)) return []

  return inlineFileContents.filter((file): file is InlineFileContent => {
    if (!file || typeof file !== 'object') return false
    const { content, name } = file as { content?: unknown; name?: unknown }

    const hasContent = typeof content === 'string' && content.length > 0
    const hasValidName =
      typeof name === 'string' || typeof name === 'undefined'

    return hasContent && hasValidName
  })
}

/**
 * How the meter counts `providerId`'s prompt: `llamacpp` through the engine's
 * own tokenizer (`getTokensCount`), `core` through the core's
 * `context/measure` (every other local engine), `estimate` for Ollama and
 * Cloud providers, or `none` when no provider is selected.
 */
function tokenCounter(
  providerId: string
): 'llamacpp' | 'core' | 'estimate' | 'none' {
  if (!providerId) return 'none'
  if (isLlamacppProvider(providerId)) return 'llamacpp'
  if (contextSupport(providerId).resize !== undefined) return 'core'
  return 'estimate'
}

function estimateMeasureMessagesTokens(
  messages: readonly ContextChatMessage[]
): number {
  return messages.reduce((sum, message) => {
    const content = typeof message.content === 'string' ? message.content : ''
    return sum + estimateTokens(content) + MESSAGE_TEMPLATE_OVERHEAD_TOKENS
  }, 0)
}

const asText = (value: unknown): string =>
  value == null ? '' : typeof value === 'string' ? value : JSON.stringify(value)

/** A tool exchange as text, so the meter counts what the model was sent. */
function toolExchangeText(
  name: unknown,
  input: unknown,
  output: unknown
): string {
  return [
    `${typeof name === 'string' ? name : 'tool'}(${asText(input)})`,
    asText(output),
  ]
    .filter(Boolean)
    .join('\n')
}

/**
 * Tool calls and their results, counted as text alongside the message text.
 * Stored thread messages keep them in `metadata.tool_calls` (lib/messages.ts);
 * converted messages may carry them as `tool_call` content parts.
 */
export function withToolCallsAsText(message: ThreadMessage): ThreadMessage {
  const stored = (message.metadata as { tool_calls?: unknown } | undefined)
    ?.tool_calls
  const hasParts = message.content.some((c) => c.type === ContentType.ToolCall)
  if (!hasParts && !Array.isArray(stored)) return message
  const textPart = (value: string) => ({
    type: ContentType.Text,
    text: { value, annotations: [] },
  })

  const content = hasParts
    ? message.content.map((part) =>
        part.type === ContentType.ToolCall
          ? textPart(toolExchangeText(part.tool_name, part.input, part.output))
          : part
      )
    : [...message.content]
  if (!hasParts && Array.isArray(stored)) {
    for (const call of stored) {
      if (!call?.tool?.function) continue
      const { name, arguments: args } = call.tool.function
      content.push(textPart(toolExchangeText(name, args, call.response)))
    }
  }
  return { ...message, content }
}

/** The thread's messages as the core measures them: text plus tool exchanges. */
function toMeasureMessages(messages: ThreadMessage[]): ContextChatMessage[] {
  return messages
    .map((message) => ({
      role: message.role,
      content: message.content
        .filter((content) => content.type === ContentType.Text)
        .map((content) => content.text?.value ?? '')
        .join('\n'),
    }))
    .filter((message) => message.content.trim() !== '')
}

export const useTokensCount = (
  messages: ThreadMessage[] = [],
  uploadedFiles?: Array<{
    name: string
    type: string
    size: number
    base64: string
    dataUrl: string
  }>
) => {
  const [tokenData, setTokenData] = useState<TokenCountData>({
    tokenCount: 0,
    loading: false,
    isNearLimit: false,
  })

  const debounceTimeoutRef = useRef<NodeJS.Timeout | undefined>(undefined)
  const latestCalculationRef = useRef<(() => Promise<void>) | null>(null)
  const inFlightRef = useRef(false)
  const needsRecalcRef = useRef(false)
  const isIncreasingContextSize = useRef<boolean>(false)
  const serviceHub = useServiceHub()
  const { selectedModel, selectedProvider } = useModelProvider()
  const { prompt } = usePrompt()
  // The thread's compaction: a local model is sent its summary in place of
  // the messages before its boundary, so the meter counts that.
  const rawCompaction = useThreads((state) =>
    state.currentThreadId
      ? state.threads[state.currentThreadId]?.metadata?.[
          COMPACTION_METADATA_KEY
        ]
      : undefined
  )
  const sentMessages = useMemo(() => {
    const compaction = compactsHistory(selectedProvider)
      ? appliedCompaction(
          messages,
          readThreadCompaction({ [COMPACTION_METADATA_KEY]: rawCompaction })
        )
      : undefined
    if (!compaction) return messages
    const start = messages.findIndex((m) => m.id === compaction.upToMessageId)
    const summary = {
      id: 'compaction-summary',
      thread_id: messages[start]?.thread_id ?? '',
      role: 'system',
      content: [
        {
          type: ContentType.Text,
          text: { value: summaryBlock(compaction.summary), annotations: [] },
        },
      ],
      created_at: 0,
    } as unknown as ThreadMessage
    return [summary, ...messages.slice(start)]
  }, [messages, rawCompaction, selectedProvider])

  // Tool results can fill most of the window. Serialize the saved history
  // once when it changes instead of rebuilding it on every draft keystroke.
  const countedHistory = useMemo(() => {
    return sentMessages.map((e) => {
      // Pull inline file contents stored on the message metadata
      const inlineFileContents = getInlineFileContents(e.metadata)

      const buildInlineText = (base: string) => {
        if (!inlineFileContents.length) return base
        const formatted = inlineFileContents
          .map((f) => `File: ${f.name || 'attachment'}\n${f.content ?? ''}`)
          .join('\n\n')
        return base ? `${base}\n\n${formatted}` : formatted
      }

      return withToolCallsAsText({
        ...e,
        content: e.content.map((c) => ({
          ...c,
          text:
            c.type === 'text'
              ? {
                  value: removeReasoningContent(
                    buildInlineText(c.text?.value ?? '.')
                  ),
                  annotations: [],
                }
              : c.text,
        })),
      })
    })
  }, [sentMessages])

  // Create messages with current prompt for live calculation.
  // This mirrors the payload sent to token counting by appending the draft
  // user message (text plus any uploaded images) to the existing thread
  // history so the model sees the full context that will be submitted.
  const messagesWithPrompt = useMemo(() => {
    const result = [...countedHistory]
    if (prompt.trim() || (uploadedFiles && uploadedFiles.length > 0)) {
      const content = []

      // Add text content if prompt exists
      if (prompt.trim()) {
        content.push({ type: ContentType.Text, text: { value: prompt } })
      }

      // Add image content for uploaded files
      if (uploadedFiles && uploadedFiles.length > 0) {
        uploadedFiles.forEach((file) => {
          content.push({
            type: ContentType.Image,
            image_url: {
              url: file.dataUrl,
              detail: 'high', // Default to high detail for token calculation
            },
          })
        })
      }

      if (content.length > 0) {
        result.push({
          id: 'temp-prompt',
          thread_id: '',
          role: 'user',
          content,
          created_at: Date.now(),
        } as ThreadMessage)
      }
    }
    return result
  }, [countedHistory, prompt, uploadedFiles])

  const [ollamaWindowTokens, setOllamaWindowTokens] = useState<
    number | undefined
  >(undefined)
  const isAnyChatStreaming = useChatSessions((state) =>
    Object.values(state.sessions).some((session) => session.isStreaming)
  )

  const refreshOllamaContext = useCallback(async () => {
    if (!selectedModel?.id || !isOllamaProvider(selectedProvider)) {
      setOllamaWindowTokens(undefined)
      return
    }
    const provider = useModelProvider
      .getState()
      .getProviderByName(selectedProvider)
    if (!provider?.base_url) {
      setOllamaWindowTokens(undefined)
      return
    }
    const modelId = selectedModel.id
    const live = await fetchOllamaLiveContextLength(provider, modelId)
    if (!live) return
    // Guard against stale response if user switched model/provider mid-flight.
    const latestState = useModelProvider.getState()
    if (
      latestState.selectedProvider !== selectedProvider ||
      latestState.selectedModel?.id !== modelId
    ) {
      return
    }
    setOllamaWindowTokens(live.contextLength)
    // When Ollama reports an active runtime window via `/api/ps` or a local
    // server `OLLAMA_CONTEXT_LENGTH`, sync it onto the model entry so every
    // view and preflight check sees the live value instead of the 1M GGUF max.
    if (live.source === 'ps' || live.source === 'env') {
      const current = latestState.getProviderByName(selectedProvider)
      const existing = current?.models.find((m) => m.id === modelId)
      if (current && existing && existing.contextLength !== live.contextLength) {
        latestState.updateProvider(selectedProvider, {
          models: current.models.map((m) =>
            m.id === modelId ? { ...m, contextLength: live.contextLength } : m
          ),
        })
      }
    }
  }, [selectedProvider, selectedModel?.id])

  useEffect(() => {
    void refreshOllamaContext()
  }, [refreshOllamaContext, messages.length, isAnyChatStreaming])

  // Re-probe Ollama when the user returns to the window (e.g. after restarting
  // Ollama with a different OLLAMA_CONTEXT_LENGTH in their launcher script).
  useEffect(() => {
    if (!selectedModel?.id || !isOllamaProvider(selectedProvider)) return
    const handleFocus = () => {
      void refreshOllamaContext()
    }
    window.addEventListener('focus', handleFocus)
    return () => {
      window.removeEventListener('focus', handleFocus)
    }
  }, [selectedProvider, selectedModel?.id, refreshOllamaContext])

  const getMaxTokens = useCallback(() => {
    const maxTokensValue =
      selectedModel?.settings?.ctx_len?.controller_props?.value
    if (typeof maxTokensValue === 'string') {
      const parsed = parseInt(maxTokensValue, 10)
      if (Number.isFinite(parsed) && parsed > 0) return parsed
    }
    if (typeof maxTokensValue === 'number' && maxTokensValue > 0) {
      return maxTokensValue
    }
    if (
      typeof selectedModel?.contextLength === 'number' &&
      Number.isFinite(selectedModel.contextLength) &&
      selectedModel.contextLength > 0
    ) {
      return selectedModel.contextLength
    }
    return undefined
  }, [
    selectedModel?.settings?.ctx_len?.controller_props?.value,
    selectedModel?.contextLength,
  ])

  // Debounced calculation that includes current prompt
  const runTokenCalculation = useCallback(async () => {
    const modelId = selectedModel?.id
    const maxTokensNum = ollamaWindowTokens ?? getMaxTokens()
    const counter = tokenCounter(selectedProvider)

    if (!modelId || counter === 'none' || messagesWithPrompt.length === 0) {
      setTokenData({
        tokenCount: 0,
        maxTokens: maxTokensNum,
        ...(ollamaWindowTokens !== undefined
          ? { windowTokens: ollamaWindowTokens }
          : {}),
        loading: false,
        isNearLimit: false,
      })
      return
    }

    if (counter === 'estimate') {
      const tokenCount = estimateMeasureMessagesTokens(
        toMeasureMessages(messagesWithPrompt)
      )
      const windowTokens = ollamaWindowTokens
      const maxTokens = windowTokens ?? maxTokensNum
      const percentage = maxTokens ? (tokenCount / maxTokens) * 100 : undefined
      const isNearLimit = percentage ? percentage > 85 : false
      setTokenData({
        tokenCount,
        maxTokens,
        windowTokens,
        percentage,
        isNearLimit,
        loading: false,
      })
      return
    }

    if (inFlightRef.current) {
      needsRecalcRef.current = true
      console.debug('[TokenCounter] skipping — call already in flight')
      return
    }

    inFlightRef.current = true
    needsRecalcRef.current = false

    console.debug('[TokenCounter] calculating', {
      modelId,
      provider: selectedProvider,
      messagesCount: messagesWithPrompt.length,
      maxTokensNum,
      ctxLenRaw: selectedModel?.settings?.ctx_len,
    })

    setTokenData((prev) => ({
      ...prev,
      loading: true,
      error: undefined,
      maxTokens: maxTokensNum,
    }))

    try {
      let tokenCount: number
      let windowTokens: number | undefined
      if (counter === 'core') {
        // Every local engine other than llama.cpp: the core counts with the
        // engine's tokenizer where it has one, and knows the window.
        const measured = await measureContext(selectedProvider, modelId, {
          messages: toMeasureMessages(messagesWithPrompt),
        })
        tokenCount = measured?.promptTokens ?? 0
        windowTokens = measured?.windowTokens
      } else {
        tokenCount = await serviceHub
          .models()
          .getTokensCount(modelId, messagesWithPrompt)
      }
      const maxTokens = windowTokens ?? maxTokensNum

      console.debug('[TokenCounter] result', { tokenCount, maxTokens })

      const percentage = maxTokens ? (tokenCount / maxTokens) * 100 : undefined
      const isNearLimit = percentage ? percentage > 85 : false

      setTokenData({
        tokenCount,
        maxTokens,
        windowTokens,
        percentage,
        isNearLimit,
        loading: false,
      })
    } catch (error) {
      console.error('[TokenCounter] failed to calculate tokens:', error)

      setTokenData((prev) => ({
        ...prev,
        maxTokens: maxTokensNum,
        loading: false,
        error:
          error instanceof Error ? error.message : 'Failed to calculate tokens',
      }))
    } finally {
      inFlightRef.current = false
      if (needsRecalcRef.current) {
        needsRecalcRef.current = false
        console.debug('[TokenCounter] re-running queued calculation')
        void latestCalculationRef.current?.()
      }
    }
  }, [
    selectedModel?.id,
    selectedModel?.settings?.ctx_len,
    selectedProvider,
    messagesWithPrompt,
    serviceHub,
    getMaxTokens,
    ollamaWindowTokens,
  ])

  useEffect(() => {
    latestCalculationRef.current = runTokenCalculation
  }, [runTokenCalculation])

  // Debounced effect that triggers when prompt or messages change
  useEffect(() => {
    // Clear existing timeout
    if (debounceTimeoutRef.current) {
      clearTimeout(debounceTimeoutRef.current)
    }

    // Skip calculation if we're currently increasing context size
    if (isIncreasingContextSize.current) {
      return
    }

    // Only calculate if we have messages or a prompt
    if (
      messagesWithPrompt.length > 0 &&
      tokenCounter(selectedProvider) !== 'none' &&
      selectedModel?.id
    ) {
      debounceTimeoutRef.current = setTimeout(() => {
        void latestCalculationRef.current?.()
      }, 500) // 500ms debounce to reduce repeated token calculations
    } else {
      const maxTokens = ollamaWindowTokens ?? getMaxTokens()
      setTokenData({
        tokenCount: 0,
        maxTokens,
        ...(ollamaWindowTokens !== undefined
          ? { windowTokens: ollamaWindowTokens }
          : {}),
        loading: false,
        isNearLimit: false,
      })
    }

    return () => {
      if (debounceTimeoutRef.current) {
        clearTimeout(debounceTimeoutRef.current)
      }
    }
  }, [
    prompt,
    messages.length,
    selectedModel?.id,
    selectedProvider,
    messagesWithPrompt.length,
    messagesWithPrompt,
    getMaxTokens,
    ollamaWindowTokens,
  ])

  // Manual calculation function (for click events / popover open)
  const calculateTokens = useCallback(async () => {
    // Trigger the debounced calculation immediately
    if (debounceTimeoutRef.current) {
      clearTimeout(debounceTimeoutRef.current)
    }
    await refreshOllamaContext()
    await latestCalculationRef.current?.()
  }, [refreshOllamaContext])

  return {
    ...tokenData,
    calculateTokens,
  }
}
