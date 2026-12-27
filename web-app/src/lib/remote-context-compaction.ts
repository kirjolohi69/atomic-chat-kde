import { generateText, type LanguageModel } from 'ai'
import { contextSupport } from '@/lib/context-support'
import {
  COMPACTION_TARGET_RATIO,
  CONTEXT_FIT_RATIO,
  summaryBlock,
  type CompactResult,
  type ContextChatMessage,
} from '@/lib/core-context-contract'
import {
  DEFAULT_OUTPUT_RESERVE_TOKENS,
  MESSAGE_TEMPLATE_OVERHEAD_TOKENS,
  TOOL_TEMPLATE_OVERHEAD_TOKENS,
  estimateTokens,
} from '@/lib/prompt-size'

export type RemoteCompactOutcome =
  | { ok: true; result: CompactResult }
  | { ok: false; reason: 'failed' | 'nothing' }

const COMPACTION_SYSTEM_PROMPT = `You summarize earlier parts of a conversation so the assistant can continue seamlessly with a smaller context window.
Write a concise, factual summary in the same language as the conversation.
Preserve:
- User goals, preferences, constraints, and decisions already made
- Important facts, numbers, file paths, symbol names, commands, and code snippets or conclusions
- Open questions or pending next steps
Do not include filler, greetings, or meta-commentary about summarizing.`

/** Cap any single message in the summarization input so one huge tool dump cannot blow the summarizer window. */
const MAX_TRANSCRIPT_MESSAGE_CHARS = 16_000
const SUMMARY_ESTIMATE_RESERVE_TOKENS = 600

/**
 * True for providers whose sessions live inside `atomic-core` (and therefore
 * use `/models/:provider/:model/{context/measure,compact}`).
 * False for Ollama, Cloud providers, and custom OpenAI-compatible endpoints.
 */
export function isCoreCompactionProvider(
  providerId: string | undefined
): boolean {
  return contextSupport(providerId).resize !== undefined
}

function messageContentText(message: ContextChatMessage): string {
  if (typeof message.content === 'string') return message.content
  if (message.content == null) return ''
  try {
    return JSON.stringify(message.content)
  } catch {
    return ''
  }
}

export function estimateContextMessageTokens(
  message: ContextChatMessage
): number {
  return (
    estimateTokens(messageContentText(message)) +
    MESSAGE_TEMPLATE_OVERHEAD_TOKENS
  )
}

export function estimateOpenAiToolsTokens(tools: readonly unknown[] | undefined): number {
  if (!tools || tools.length === 0) return 0
  return tools.reduce<number>((sum, tool) => {
    try {
      return sum + estimateTokens(JSON.stringify(tool)) + TOOL_TEMPLATE_OVERHEAD_TOKENS
    } catch {
      return sum + TOOL_TEMPLATE_OVERHEAD_TOKENS
    }
  }, 0)
}

export function estimateRemotePromptTokens(
  messages: readonly ContextChatMessage[],
  tools?: readonly unknown[]
): number {
  const messagesTotal = messages.reduce(
    (sum, msg) => sum + estimateContextMessageTokens(msg),
    0
  )
  return messagesTotal + estimateOpenAiToolsTokens(tools)
}

/**
 * Strip any `<think>...</think>` reasoning blocks that a reasoning model might
 * include in plain text before storing the summary.
 */
export function stripReasoningTags(text: string): string {
  return text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim()
}

/**
 * Extract an earlier `<conversation_summary>` block from the system message so
 * repeated compactions roll previous summaries forward instead of losing them.
 */
function extractExistingSummary(
  messages: readonly ContextChatMessage[]
): string | undefined {
  for (const msg of messages) {
    if (msg.role !== 'system') continue
    const content = messageContentText(msg)
    const match = content.match(
      /<conversation_summary>([\s\S]*?)<\/conversation_summary>/i
    )
    if (match?.[1]?.trim()) {
      return match[1].trim()
    }
  }
  return undefined
}

/**
 * Pick the `keepFrom` index (a `user` message boundary in `messages`) for
 * remote/Ollama compaction:
 * - Always summarizes at least one earlier non-system message and keeps at
 *   least the latest `user` message onward.
 * - When overflowing a known `windowTokens`, keeps as many recent user turns as
 *   fit inside `COMPACTION_TARGET_RATIO * windowTokens`.
 * - When triggered manually while the conversation still fits, summarizes all
 *   turns before the latest `user` turn so manual compaction always compacts
 *   meaningful history.
 */
export function chooseCompactionKeepFrom(args: {
  messages: readonly ContextChatMessage[]
  tools?: readonly unknown[]
  windowTokens?: number
  reserveTokens?: number
}): number | undefined {
  const { messages, tools, windowTokens } = args
  const reserve = args.reserveTokens ?? DEFAULT_OUTPUT_RESERVE_TOKENS

  const firstNonSystem = messages.findIndex((m) => m.role !== 'system')
  if (firstNonSystem < 0) return undefined

  const userBoundaries: number[] = []
  for (let i = firstNonSystem + 1; i < messages.length; i += 1) {
    if (messages[i].role === 'user') {
      userBoundaries.push(i)
    }
  }
  if (userBoundaries.length === 0) return undefined

  const latestUser = userBoundaries[userBoundaries.length - 1]
  if (windowTokens === undefined || !(windowTokens > 0)) {
    return latestUser
  }

  const tokensBefore = estimateRemotePromptTokens(messages, tools)
  const overflowing = tokensBefore + reserve > windowTokens * CONTEXT_FIT_RATIO
  if (!overflowing) {
    return latestUser
  }

  const fixedTokens =
    messages
      .filter((m) => m.role === 'system')
      .reduce((sum, m) => sum + estimateContextMessageTokens(m), 0) +
    estimateOpenAiToolsTokens(tools) +
    SUMMARY_ESTIMATE_RESERVE_TOKENS

  const targetBudget = Math.max(
    0,
    Math.floor(windowTokens * COMPACTION_TARGET_RATIO) - fixedTokens
  )

  // Try keeping as many recent turns as fit within the target budget, falling
  // back to the latest user turn when even one turn is large.
  for (const boundary of userBoundaries) {
    let keptTokens = 0
    for (let i = boundary; i < messages.length; i += 1) {
      keptTokens += estimateContextMessageTokens(messages[i])
    }
    if (keptTokens <= targetBudget) {
      return boundary
    }
  }
  return latestUser
}

function clipForTranscript(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const head = Math.floor(maxChars * 0.7)
  const tail = maxChars - head
  return `${text.slice(0, head)}\n...[truncated ${text.length - maxChars} chars]...\n${text.slice(-tail)}`
}

export function formatCompactionTranscript(
  messages: readonly ContextChatMessage[],
  keepFrom: number,
  maxTotalChars?: number
): { transcript: string; summarizedCount: number } {
  const parts: string[] = []
  const priorSummary = extractExistingSummary(messages)
  if (priorSummary) {
    parts.push(`Previous summary:\n${priorSummary}`)
  }

  let summarizedCount = 0
  for (let i = 0; i < keepFrom; i += 1) {
    const msg = messages[i]
    if (msg.role === 'system') continue
    summarizedCount += 1
    const raw = messageContentText(msg).trim()
    if (!raw) continue
    const roleLabel =
      msg.role === 'user'
        ? 'User'
        : msg.role === 'assistant'
          ? 'Assistant'
          : msg.role === 'tool'
            ? 'Tool'
            : msg.role
    parts.push(
      `${roleLabel}:\n${clipForTranscript(raw, MAX_TRANSCRIPT_MESSAGE_CHARS)}`
    )
  }

  let transcript = parts.join('\n\n')
  if (maxTotalChars && transcript.length > maxTotalChars) {
    transcript = clipForTranscript(transcript, maxTotalChars)
  }
  return { transcript, summarizedCount }
}

export async function compactRemoteContext(args: {
  model: LanguageModel
  messages: readonly ContextChatMessage[]
  tools?: readonly unknown[]
  windowTokens?: number
  reserveTokens?: number
  abortSignal?: AbortSignal
}): Promise<RemoteCompactOutcome> {
  const keepFrom = chooseCompactionKeepFrom({
    messages: args.messages,
    tools: args.tools,
    windowTokens: args.windowTokens,
    reserveTokens: args.reserveTokens,
  })
  if (keepFrom === undefined) {
    return { ok: false, reason: 'nothing' }
  }

  // Leave ample room inside the active window for the summarization prompt + output.
  const maxTranscriptChars =
    args.windowTokens && args.windowTokens > 0
      ? Math.max(4_000, Math.floor(args.windowTokens * 0.65 * 3.2))
      : undefined
  const { transcript, summarizedCount } = formatCompactionTranscript(
    args.messages,
    keepFrom,
    maxTranscriptChars
  )
  if (summarizedCount === 0 || !transcript.trim()) {
    return { ok: false, reason: 'nothing' }
  }

  const tokensBefore = estimateRemotePromptTokens(args.messages, args.tools)
  const summaryMaxTokens =
    args.windowTokens && args.windowTokens > 0
      ? Math.min(2048, Math.max(512, Math.floor(args.windowTokens * 0.2)))
      : 1024

  try {
    const response = await generateText({
      model: args.model,
      system: COMPACTION_SYSTEM_PROMPT,
      prompt: `Summarize the following conversation history:\n\n${transcript}`,
      maxOutputTokens: summaryMaxTokens,
      abortSignal: args.abortSignal,
    })
    const summary = stripReasoningTags(response.text ?? '')
    if (!summary) {
      return { ok: false, reason: 'failed' }
    }

    const keptSystem = args.messages.filter((m) => m.role === 'system')
    const keptTail = args.messages.slice(keepFrom)
    const tokensAfter =
      estimateRemotePromptTokens([...keptSystem, ...keptTail], args.tools) +
      estimateTokens(summaryBlock(summary))

    return {
      ok: true,
      result: {
        summary,
        keepFrom,
        summarizedCount,
        tokensBefore,
        tokensAfter,
        cached: false,
      },
    }
  } catch (error) {
    console.warn('[chat] remote context compaction failed:', error)
    return { ok: false, reason: 'failed' }
  }
}
