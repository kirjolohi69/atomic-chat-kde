import type { UIMessage } from 'ai'
import type {
  AtomicAgentCodingMode,
  AtomicAgentStreamEnvelope,
  AtomicAgentSyncProviderRequest,
} from '@/services/atomic-agent/tauri'

export type AtomicAgentPlanItem = {
  step: string
  status: 'pending' | 'in_progress' | 'completed' | 'cancelled'
}

export type AtomicAgentQuestionOption = {
  label: string
  description?: string
}

export type AtomicAgentUserQuestion = {
  question: string
  header?: string
  multiSelect?: boolean
  allowOther?: boolean
  options?: AtomicAgentQuestionOption[]
}

export type AtomicAgentApprovalRequest = {
  approvalId: string
  sessionId?: string
  tool: string
  category: string
  reason: string
  preview?: string
  affectedResources?: string[]
  commandShape?: string
  riskLevel?: string
  riskNote?: string
  riskReason?: string
  egress?: {
    kind?: string
    host?: string
    direction?: string
    label?: string
  }
  canAlways?: boolean
  alwaysLabel?: string
  canShape?: boolean
  question?: AtomicAgentUserQuestion
  secretPrompt?: {
    prompt?: string
    command?: string
  }
}

export type AtomicAgentTurnDraft = {
  assistantMessage: UIMessage
  plan: AtomicAgentPlanItem[]
  status?: string
  error?: string
  sessionId?: string
  tokens?: number
  didTouchFiles: boolean
}

export function mapApprovalModeToCodingMode(
  approvalMode: 'manual' | 'skip' | 'auto' | 'full' | undefined,
  planMode: boolean,
  options?: { allowTurbo?: boolean; defaultTurbo?: boolean }
): AtomicAgentCodingMode {
  if (planMode) return 'plan'
  const allowTurbo = options?.allowTurbo === true
  if (approvalMode === 'skip' || approvalMode === 'full') {
    // Local sessions NEVER enter Turbo (`bypass`); they cap at `auto`
    // (auto-edit inside explicitly granted RW folders while still asking on
    // shell/external actions). Only isolated VM targets may enter `bypass`.
    return allowTurbo ? 'bypass' : 'auto'
  }
  if (approvalMode === undefined && allowTurbo && options?.defaultTurbo) {
    return 'bypass'
  }
  if (approvalMode === 'auto') return 'auto'
  return 'default'
}

export type PartitionedAgentAttachments = {
  images: Array<{ name: string; dataUrl: string; mimeType: string }>
  inlineNotes: string[]
  warnings: string[]
}

/**
 * Partition composer attachments by modality against the selected model's
 * declared capabilities (e.g. text + images on vision models like Mistral 5
 * Nano, skipping unsupported audio/video with a clear warning).
 */
export function partitionAgentAttachments(
  files:
    | ReadonlyArray<{
        name: string
        mediaType?: string
        url?: string
        inlineContent?: string
      }>
    | undefined,
  supportsVision: boolean
): PartitionedAgentAttachments {
  const images: PartitionedAgentAttachments['images'] = []
  const inlineNotes: string[] = []
  const warnings: string[] = []
  if (!files || files.length === 0) {
    return { images, inlineNotes, warnings }
  }

  for (const file of files) {
    const media = (file.mediaType ?? '').toLowerCase()
    if (media.startsWith('image/')) {
      if (!supportsVision) {
        warnings.push(
          `Skipped image "${file.name}" because the selected model does not have Vision enabled.`
        )
        continue
      }
      if (file.url && file.url.startsWith('data:image/')) {
        images.push({
          name: file.name || 'image.png',
          dataUrl: file.url,
          mimeType: media,
        })
      }
      continue
    }
    if (media.startsWith('audio/') || media.startsWith('video/')) {
      warnings.push(
        `Skipped "${file.name}" (${media}): Agent mode currently supports text, documents, and images (audio/video input is not supported by this model).`
      )
      continue
    }
    if (file.inlineContent) {
      inlineNotes.push(
        `Attached file "${file.name}":\n\`\`\`\n${file.inlineContent}\n\`\`\``
      )
    } else if (file.name) {
      inlineNotes.push(`Attached file: ${file.name}`)
    }
  }

  return { images, inlineNotes, warnings }
}

const KNOWN_REASONING_MODEL_RE =
  /(?:^|\/)(?:qwen[34]|qwq|gemma4|mistral-5|muse-glimmer|deepseek-r1|deepseek-reasoner|gpt-oss|o[1-9](?![a-z])|gpt-[5-9]|claude-(?:3[-.]7|opus-[4-9]|sonnet-[4-9]|haiku-4[-.]5)|gemini-(?:2\.5|[3-9])|glm-(?:4\.[5-9]|[5-9])|kimi-(?:k2-thinking|k3)|minimax-m2)/i

export function buildSyncProviderPayload(
  provider: ModelProvider,
  model: Model,
  liveContextWindow?: number,
  reasoningEffort?: 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
): AtomicAgentSyncProviderRequest {
  const customHeaders: Record<string, string> = {}
  for (const header of provider.custom_header ?? []) {
    if (header.header && header.value) {
      customHeaders[header.header] = header.value
    }
  }
  const caps = model.capabilities ?? []
  const supportsReasoning =
    model.reasoning?.supportsThinking !== undefined
      ? model.reasoning.supportsThinking
      : caps.includes('reasoning') || KNOWN_REASONING_MODEL_RE.test(model.id)
  const ctxSetting = Number(model.settings?.ctx_len?.controller_props?.value)
  const contextWindow =
    typeof liveContextWindow === 'number' &&
    Number.isFinite(liveContextWindow) &&
    liveContextWindow > 0
      ? liveContextWindow
      : Number.isFinite(ctxSetting) && ctxSetting > 0
        ? ctxSetting
        : typeof model.contextLength === 'number' &&
            Number.isFinite(model.contextLength) &&
            model.contextLength > 0
          ? model.contextLength
          : undefined

  return {
    providerId: provider.provider,
    baseUrl: provider.base_url ?? '',
    apiKey: provider.api_key ?? null,
    model: model.id,
    ...(contextWindow ? { contextWindow } : {}),
    supportsVision: caps.includes('vision'),
    supportsTools: true,
    ...(Object.keys(customHeaders).length > 0 ? { customHeaders } : {}),
    ...(supportsReasoning && reasoningEffort ? { reasoningEffort } : {}),
  }
}

export function createEmptyAssistantMessage(id: string): UIMessage {
  return {
    id,
    role: 'assistant',
    parts: [],
    metadata: { createdAt: Date.now() },
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function isFileMutatingTool(tool: string): boolean {
  const lower = tool.toLowerCase()
  return (
    lower.includes('fs.') ||
    lower.includes('file') ||
    lower.includes('write') ||
    lower.includes('edit') ||
    lower.includes('patch') ||
    lower.includes('move') ||
    lower.includes('shell')
  )
}

/**
 * Pure reducer that applies one SSE frame from `atomic-agent serve` onto the
 * in-flight turn draft.
 */
export function applyAtomicAgentTurnEvent(
  draft: AtomicAgentTurnDraft,
  envelope: AtomicAgentStreamEnvelope
): AtomicAgentTurnDraft {
  const data = asRecord(envelope.data)
  const parts = [...draft.assistantMessage.parts]
  let plan = draft.plan
  let status = draft.status
  let error = draft.error
  let sessionId = draft.sessionId
  let tokens = draft.tokens
  let didTouchFiles = draft.didTouchFiles

  if (data && typeof data.session_id === 'string' && data.session_id) {
    sessionId = data.session_id
  }

  const finalizeReasoningParts = () => {
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i]
      if (p.type === 'reasoning' && p.state !== 'done') {
        parts[i] = { ...p, state: 'done' }
      }
    }
  }

  const appendReasoningText = (text: string) => {
    if (!text) return
    const last = parts.at(-1)
    if (last && last.type === 'reasoning') {
      parts[parts.length - 1] = {
        ...last,
        text: last.text + text,
        state: 'streaming',
      }
    } else {
      parts.push({ type: 'reasoning', text, state: 'streaming' })
    }
  }

  switch (envelope.event) {
    case 'session_id':
      break

    case 'chunk': {
      const choices = Array.isArray(data?.choices) ? data.choices : []
      const first = asRecord(choices[0])
      const delta = asRecord(first?.delta)
      const reasoningChunk =
        typeof delta?.reasoning === 'string' && delta.reasoning
          ? delta.reasoning
          : typeof delta?.reasoning_content === 'string' && delta.reasoning_content
            ? delta.reasoning_content
            : typeof delta?.thinking === 'string' && delta.thinking
              ? delta.thinking
              : ''
      if (reasoningChunk) {
        appendReasoningText(reasoningChunk)
      }
      const content = typeof delta?.content === 'string' ? delta.content : ''
      if (content) {
        finalizeReasoningParts()
        status = undefined
        const last = parts.at(-1)
        if (last && last.type === 'text') {
          parts[parts.length - 1] = {
            ...last,
            text: last.text + content,
          }
        } else {
          parts.push({ type: 'text', text: content })
        }
      }
      const usage = asRecord(data?.usage)
      const total = Number(usage?.total_tokens ?? usage?.prompt_tokens)
      if (Number.isFinite(total) && total > 0) {
        tokens = total
      }
      break
    }

    case 'reply_polished': {
      const polished = typeof data?.text === 'string' ? data.text : ''
      if (polished) {
        finalizeReasoningParts()
        let replaced = false
        for (let i = parts.length - 1; i >= 0; i--) {
          if (parts[i].type === 'text') {
            parts[i] = { type: 'text', text: polished }
            replaced = true
            break
          }
        }
        if (!replaced) {
          parts.push({ type: 'text', text: polished })
        }
      }
      break
    }

    case 'reasoning_progress': {
      const text = typeof data?.text === 'string' ? data.text : ''
      appendReasoningText(text)
      break
    }

    case 'progress_note': {
      const text = typeof data?.text === 'string' ? data.text.trim() : ''
      if (text) status = text
      break
    }

    case 'turn_phase': {
      const explicitLabel =
        typeof data?.label === 'string' && data.label.trim()
          ? data.label.trim()
          : undefined
      if (explicitLabel) {
        status = explicitLabel
      } else if (typeof data?.phase === 'string' && data.phase.trim()) {
        const rawPhase = data.phase.trim()
        const phaseLabels: Record<string, string> = {
          processing_prompt: 'Processing prompt…',
          thinking: 'Thinking…',
          planning: 'Planning…',
          running_tools: 'Running tools…',
          executing_tools: 'Running tools…',
          generating_reply: 'Writing reply…',
          responding: 'Writing reply…',
          compacting: 'Compacting context…',
          awaiting_approval: 'Waiting for approval…',
        }
        status =
          phaseLabels[rawPhase] ??
          `${rawPhase.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase())}…`
      }
      break
    }

    case 'plan_updated': {
      const planObj = asRecord(data?.plan)
      const rawItems = Array.isArray(planObj?.items) ? planObj.items : []
      plan = rawItems
        .map((item) => {
          const rec = asRecord(item)
          const step = typeof rec?.step === 'string' ? rec.step : ''
          const rawStatus = typeof rec?.status === 'string' ? rec.status : 'pending'
          const normalizedStatus: AtomicAgentPlanItem['status'] =
            rawStatus === 'completed' ||
            rawStatus === 'done'
              ? 'completed'
              : rawStatus === 'in_progress' || rawStatus === 'running'
                ? 'in_progress'
                : rawStatus === 'cancelled' || rawStatus === 'skipped'
                  ? 'cancelled'
                  : 'pending'
          return { step, status: normalizedStatus }
        })
        .filter((item) => item.step.length > 0)
      break
    }

    case 'tool_progress': {
      finalizeReasoningParts()
      const toolName = typeof data?.tool === 'string' ? data.tool : 'tool'
      const callId =
        typeof data?.call_id === 'string' && data.call_id
          ? data.call_id
          : `call-${parts.length}`
      const line = typeof data?.line === 'string' ? data.line : undefined
      const label = typeof data?.label === 'string' ? data.label : undefined
      if (line) status = line
      const input: Record<string, unknown> = {}
      if (line) input.description = line
      if (label) input.args = label

      const existingIdx = parts.findIndex(
        (part) =>
          part.type === 'dynamic-tool' &&
          'toolCallId' in part &&
          part.toolCallId === callId
      )
      const toolPart = {
        type: 'dynamic-tool' as const,
        toolName,
        toolCallId: callId,
        state: 'input-available' as const,
        input,
      }
      if (existingIdx >= 0) {
        parts[existingIdx] = toolPart
      } else {
        parts.push(toolPart)
      }
      break
    }

    case 'tool_update': {
      const line =
        typeof data?.message === 'string'
          ? data.message
          : typeof data?.line === 'string'
            ? data.line
            : undefined
      if (line) status = line
      break
    }

    case 'tool_result': {
      const toolName = typeof data?.tool === 'string' ? data.tool : 'tool'
      const callId =
        typeof data?.call_id === 'string' && data.call_id
          ? data.call_id
          : `call-${parts.length}`
      const resultStatus = typeof data?.status === 'string' ? data.status : 'ok'
      const summary = typeof data?.summary === 'string' ? data.summary : ''
      const line = typeof data?.line === 'string' ? data.line : ''
      const failed = resultStatus !== 'ok'
      if (isFileMutatingTool(toolName)) {
        didTouchFiles = true
      }
      status = undefined

      const existingIdx = parts.findIndex(
        (part) =>
          part.type === 'dynamic-tool' &&
          'toolCallId' in part &&
          part.toolCallId === callId
      )
      const existingInput =
        existingIdx >= 0 &&
        parts[existingIdx].type === 'dynamic-tool' &&
        'input' in parts[existingIdx]
          ? parts[existingIdx].input
          : line
            ? { description: line }
            : {}

      const updatedPart = failed
        ? {
            type: 'dynamic-tool' as const,
            toolName,
            toolCallId: callId,
            state: 'output-error' as const,
            input: existingInput,
            errorText: summary || line || `Tool ${resultStatus}`,
          }
        : {
            type: 'dynamic-tool' as const,
            toolName,
            toolCallId: callId,
            state: 'output-available' as const,
            input: existingInput,
            output: summary || line || 'Done',
          }

      if (existingIdx >= 0) {
        parts[existingIdx] = updatedPart
      } else {
        parts.push(updatedPart)
      }
      break
    }

    case 'usage': {
      const usage = asRecord(data?.usage)
      const total = Number(usage?.total_tokens ?? usage?.prompt_tokens)
      if (Number.isFinite(total) && total > 0) {
        tokens = total
      }
      break
    }

    case 'error': {
      finalizeReasoningParts()
      const errObj = asRecord(data?.error)
      const msg =
        (typeof errObj?.message === 'string' && errObj.message) ||
        (typeof data?.message === 'string' && data.message) ||
        (typeof envelope.data === 'string' && envelope.data) ||
        'Atomic Agent encountered an error'
      error = msg
      status = undefined
      break
    }

    case 'done': {
      finalizeReasoningParts()
      status = undefined
      break
    }
  }

  return {
    assistantMessage: {
      ...draft.assistantMessage,
      parts,
    },
    plan,
    status,
    error,
    sessionId,
    tokens,
    didTouchFiles,
  }
}

/**
 * If a finished turn's live SSE stream emitted no reasoning parts (for example
 * on a non-streamed retry or unary fallback) while the authoritative server
 * session turn recorded reasoning, backfill those reasoning parts onto the
 * assistant message so the "Thought for …" disclosure still appears.
 */
export function backfillAssistantReasoningFromSession(
  liveAssistant: UIMessage,
  refreshedMessages: readonly UIMessage[]
): UIMessage {
  const hasLiveReasoning = liveAssistant.parts.some(
    (part) => part.type === 'reasoning' && Boolean(part.text?.trim())
  )
  if (hasLiveReasoning) return liveAssistant

  const latestServerMessage = refreshedMessages.at(-1)
  if (!latestServerMessage || latestServerMessage.role !== 'assistant') {
    return liveAssistant
  }

  const serverReasoningParts = latestServerMessage.parts
    .filter((part) => part.type === 'reasoning' && Boolean(part.text?.trim()))
    .map((part) =>
      part.type === 'reasoning' ? { ...part, state: 'done' as const } : part
    )
  if (serverReasoningParts.length === 0) return liveAssistant

  return {
    ...liveAssistant,
    parts: [...serverReasoningParts, ...liveAssistant.parts],
  }
}

const ATTACHED_IMAGES_BLOCK_RE =
  /\s*<atomic_attached_images>[\s\S]*?<\/atomic_attached_images>\s*/g

/**
 * Remove the internal `<atomic_attached_images>...</atomic_attached_images>`
 * visual-transcription / workspace-staging block appended to user turns so chat
 * bubbles and restored Rewind drafts show only what the user actually typed.
 */
export function stripAtomicAttachedImagesBlock(text: string): string {
  return text.replace(ATTACHED_IMAGES_BLOCK_RE, '\n\n').trim()
}

/**
 * Parse a `GET /api/sessions/{id}` payload into `UIMessage[]` when reopening or
 * rewinding a saved Atomic Agent thread.
 *
 * Atomic Agent persists transcripts in `turns: ConversationTurn[]` (`user`,
 * `assistant_tool_call`, `tool_result`, `assistant_reply`); we also accept a
 * legacy `messages` array as fallback.
 */
export function sessionPayloadToUiMessages(
  payload: Record<string, unknown>
): {
  messages: UIMessage[]
  plan: AtomicAgentPlanItem[]
  contextTokens: number | null
  contextWindow: number | null
} {
  const session = asRecord(payload.session) ?? payload
  const rawTurns = Array.isArray(session.turns)
    ? session.turns
    : Array.isArray(payload.turns)
      ? payload.turns
      : []

  const messages: UIMessage[] = []

  if (rawTurns.length > 0) {
    let currentAssistant: UIMessage | null = null
    let toolCounter = 0

    const ensureAssistant = (index: number, at?: number): UIMessage => {
      if (!currentAssistant) {
        currentAssistant = {
          id: `aa-turn-asst-${index}`,
          role: 'assistant',
          parts: [],
          metadata: { createdAt: typeof at === 'number' ? at : index },
        }
        messages.push(currentAssistant)
      }
      return currentAssistant
    }

    rawTurns.forEach((raw, index) => {
      const rec = asRecord(raw)
      if (!rec) return
      const kind = rec.kind
      const at = typeof rec.at === 'number' ? rec.at : index

      if (kind === 'user') {
        // Mid-turn steered notes fold into the active macro-turn rather than
        // starting a new user message (keeps Rewind `priorQuestions` aligned).
        if (rec.steered === true) return
        const rawText = typeof rec.text === 'string' ? rec.text : ''
        if (!rawText.trim()) return
        const cleanText = stripAtomicAttachedImagesBlock(rawText)
        currentAssistant = null
        messages.push({
          id: `aa-turn-user-${index}`,
          role: 'user',
          parts: [{ type: 'text', text: cleanText || '[Attached image]' }],
          metadata: {
            createdAt: at,
            ...(cleanText !== rawText ? { atomicTurnText: rawText } : {}),
          },
        })
        return
      }

      if (kind === 'assistant_tool_call') {
        const asst = ensureAssistant(index, at)
        const reasoning =
          typeof rec.reasoning === 'string' ? rec.reasoning.trim() : ''
        if (reasoning) {
          asst.parts.push({ type: 'reasoning', text: reasoning })
        }
        const toolName = typeof rec.tool === 'string' ? rec.tool : 'tool'
        const doneLine =
          typeof rec.done_line === 'string' && rec.done_line.trim()
            ? rec.done_line.trim()
            : undefined
        const input: Record<string, unknown> = {}
        if (doneLine) input.description = doneLine
        if (rec.args && typeof rec.args === 'object' && !Array.isArray(rec.args)) {
          input.args = rec.args
        }
        const callId = `turn-call-${toolCounter++}`
        asst.parts.push({
          type: 'dynamic-tool',
          toolName,
          toolCallId: callId,
          state: 'input-available',
          input,
        })
        return
      }

      if (kind === 'tool_result') {
        const asst = ensureAssistant(index, at)
        const toolName = typeof rec.tool === 'string' ? rec.tool : 'tool'
        const status = typeof rec.status === 'string' ? rec.status : 'ok'
        const summary = typeof rec.summary === 'string' ? rec.summary : ''
        const failed = status !== 'ok'

        let matchedIdx = -1
        for (let i = asst.parts.length - 1; i >= 0; i--) {
          const part = asst.parts[i]
          if (
            part.type === 'dynamic-tool' &&
            part.toolName === toolName &&
            part.state === 'input-available'
          ) {
            matchedIdx = i
            break
          }
        }

        if (matchedIdx >= 0) {
          const existing = asst.parts[matchedIdx]
          if (existing.type === 'dynamic-tool') {
            asst.parts[matchedIdx] = failed
              ? {
                  type: 'dynamic-tool',
                  toolName: existing.toolName,
                  toolCallId: existing.toolCallId,
                  state: 'output-error',
                  input: existing.input,
                  errorText: summary || `Tool ${status}`,
                }
              : {
                  type: 'dynamic-tool',
                  toolName: existing.toolName,
                  toolCallId: existing.toolCallId,
                  state: 'output-available',
                  input: existing.input,
                  output: summary || 'Done',
                }
          }
        } else {
          const callId = `turn-call-${toolCounter++}`
          asst.parts.push(
            failed
              ? {
                  type: 'dynamic-tool',
                  toolName,
                  toolCallId: callId,
                  state: 'output-error',
                  input: {},
                  errorText: summary || `Tool ${status}`,
                }
              : {
                  type: 'dynamic-tool',
                  toolName,
                  toolCallId: callId,
                  state: 'output-available',
                  input: {},
                  output: summary || 'Done',
                }
          )
        }
        return
      }

      if (kind === 'assistant_reply') {
        const reasoning =
          typeof rec.reasoning === 'string' ? rec.reasoning.trim() : ''
        const text = typeof rec.text === 'string' ? rec.text : ''
        if (!reasoning && !text.trim()) return
        const asst = ensureAssistant(index, at)
        if (reasoning) {
          asst.parts.push({ type: 'reasoning', text: reasoning })
        }
        if (text.trim()) {
          const last = asst.parts.at(-1)
          if (last && last.type === 'text') {
            asst.parts[asst.parts.length - 1] = {
              ...last,
              text: `${last.text}\n\n${text}`,
            }
          } else {
            asst.parts.push({ type: 'text', text })
          }
        }
      }
    })
  } else {
    const rawMessages = Array.isArray(session.messages)
      ? session.messages
      : Array.isArray(payload.messages)
        ? payload.messages
        : []

    rawMessages.forEach((raw, index) => {
      const rec = asRecord(raw)
      if (!rec) return
      const role = rec.role
      if (role !== 'user' && role !== 'assistant') return
      const content =
        typeof rec.content === 'string'
          ? rec.content
          : typeof rec.text === 'string'
            ? rec.text
            : ''
      if (!content.trim()) return
      const id =
        typeof rec.id === 'string' && rec.id ? rec.id : `aa-msg-${index}`
      messages.push({
        id,
        role,
        parts: [{ type: 'text', text: content }],
        metadata: {
          createdAt:
            typeof rec.timestamp === 'number'
              ? rec.timestamp
              : typeof rec.createdAt === 'number'
                ? rec.createdAt
                : index,
        },
      })
    })
  }

  const planObj = asRecord(session.plan)
  const rawPlanItems = Array.isArray(planObj?.items) ? planObj.items : []
  const plan: AtomicAgentPlanItem[] = rawPlanItems
    .map((item) => {
      const rec = asRecord(item)
      const step = typeof rec?.step === 'string' ? rec.step : ''
      const rawStatus = typeof rec?.status === 'string' ? rec.status : 'pending'
      const normalizedStatus: AtomicAgentPlanItem['status'] =
        rawStatus === 'completed' || rawStatus === 'done'
          ? 'completed'
          : rawStatus === 'in_progress' || rawStatus === 'running'
            ? 'in_progress'
            : rawStatus === 'cancelled' || rawStatus === 'skipped'
              ? 'cancelled'
              : 'pending'
      return { step, status: normalizedStatus }
    })
    .filter((item) => item.step.length > 0)

  const ctxUsage = asRecord(session.contextUsage) ?? asRecord(payload.contextUsage)
  const rawCtxTokens = ctxUsage?.tokens
  const contextTokens =
    typeof rawCtxTokens === 'number' &&
    Number.isFinite(rawCtxTokens) &&
    rawCtxTokens >= 0
      ? rawCtxTokens
      : null
  const rawCtxWindow = ctxUsage?.contextWindow
  const contextWindow =
    typeof rawCtxWindow === 'number' &&
    Number.isFinite(rawCtxWindow) &&
    rawCtxWindow > 0
      ? rawCtxWindow
      : null

  return { messages, plan, contextTokens, contextWindow }
}
