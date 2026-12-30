import { streamText, type LanguageModel, type ModelMessage } from 'ai'
import { ContentType, MessageStatus, type ThreadMessage } from '@janhq/core'

export const DEFAULT_USER_IMPERSONATION_PROMPT =
  "[Write your next reply from the point of view of the user, using the chat history so far as a guideline for the writing style and tone. Don't write as the assistant. Reply with only the user's message.]"

/**
 * Strip completed `<think>...</think>` blocks and any in-progress trailing
 * `<think>...` section while streaming so reasoning traces never leak into
 * the user's composer input.
 */
export function stripStreamingReasoning(text: string): string {
  let cleaned = text.replace(/<think>[\s\S]*?<\/think>/gi, '')
  const openTag = cleaned.search(/<think>/i)
  if (openTag !== -1) {
    cleaned = cleaned.slice(0, openTag)
  }
  return cleaned.replace(/^\s+/, '')
}

/**
 * Extract plain text content from a persisted `ThreadMessage`, omitting
 * reasoning blocks and non-text parts.
 */
export function extractThreadMessageText(message: ThreadMessage): string {
  if (!Array.isArray(message.content)) return ''
  const parts: string[] = []
  for (const part of message.content) {
    if (part.type === ContentType.Text && part.text?.value) {
      parts.push(part.text.value)
    }
  }
  return stripStreamingReasoning(parts.join('\n')).trim()
}

export function resolveImpersonationPrompt(customPrompt?: string): string {
  const trimmed = customPrompt?.trim()
  return trimmed ? trimmed : DEFAULT_USER_IMPERSONATION_PROMPT
}

/**
 * Build the message array sent to the active model when generating an
 * impersonated user reply (SillyTavern-style).
 */
export function buildImpersonationMessages(args: {
  threadMessages: readonly ThreadMessage[]
  impersonationPrompt?: string
  draftText?: string
}): ModelMessage[] {
  const history: ModelMessage[] = []

  for (const msg of args.threadMessages) {
    if (msg.status === MessageStatus.Error) continue
    if (msg.role !== 'user' && msg.role !== 'assistant') continue
    const text = extractThreadMessageText(msg)
    if (!text) continue
    history.push({ role: msg.role, content: text })
  }

  const effectivePrompt = resolveImpersonationPrompt(args.impersonationPrompt)
  const draft = args.draftText?.trim()
  const finalInstruction = draft
    ? `${effectivePrompt}\n\nContinue or expand the user's reply starting from this draft:\n${draft}`
    : effectivePrompt

  history.push({ role: 'user', content: finalInstruction })
  return history
}

/**
 * Stream an impersonated user reply from `model`, invoking `onUpdate` with the
 * cleaned cumulative text as tokens arrive.
 */
export async function streamUserImpersonation(args: {
  model: LanguageModel
  systemPrompt?: string
  threadMessages: readonly ThreadMessage[]
  impersonationPrompt?: string
  draftText?: string
  abortSignal?: AbortSignal
  onUpdate: (text: string) => void
}): Promise<string> {
  const messages = buildImpersonationMessages({
    threadMessages: args.threadMessages,
    impersonationPrompt: args.impersonationPrompt,
    draftText: args.draftText,
  })

  const system = args.systemPrompt?.trim() || undefined

  const result = streamText({
    model: args.model,
    system,
    messages,
    abortSignal: args.abortSignal,
  })

  let raw = ''
  let lastEmitted = ''

  for await (const delta of result.textStream) {
    raw += delta
    const cleaned = stripStreamingReasoning(raw)
    if (cleaned !== lastEmitted) {
      lastEmitted = cleaned
      args.onUpdate(cleaned)
    }
  }

  const finalText = stripStreamingReasoning(raw).trim()
  if (finalText !== lastEmitted) {
    args.onUpdate(finalText)
  }
  return finalText
}
