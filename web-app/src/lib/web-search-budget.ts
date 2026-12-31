import type { UIMessage } from '@ai-sdk/react'
import { isLocalOllamaUrl, isOllamaProvider } from './ollama-metadata'

/**
 * Exa's hosted MCP server defaults to returning full raw page scrapes for up
 * to 8 results (~30K–50K tokens per search call), and Atomic Chat's bundled
 * keyless web tool serializes both `summary` and `details.results` inside a
 * JSON string (doubling the payload). On a local Ollama model with partial CPU
 * offload (e.g. 95B MoE at ~170 tok/s prefill), 11K–33K tokens of tool output
 * adds 1–4 minutes of pure prompt-eval latency per search round.
 *
 * We therefore:
 *   1. Tighten request defaults (`numResults`, `contextMaxCharacters`,
 *      `web_fetch_exa` `maxCharacters` and URL count) for local Ollama.
 *   2. Keep stored tool outputs valid JSON so UI result cards keep working.
 *   3. Project web-search/fetch tool outputs into clean, de-duplicated plain
 *      text right before sending to local Ollama (`webSearchOutputsForModel`),
 *      enforcing a strict per-turn total character budget (~1.4K tokens -> ~8s
 *      prefill) even when the model issues multiple parallel search/fetch calls.
 */
export const LOCAL_EXA_MAX_RESULTS = 4
export const LOCAL_EXA_MAX_CONTEXT_CHARS = 4_000
export const LOCAL_EXA_MAX_FETCH_URLS = 2
export const LOCAL_EXA_MAX_CODE_TOKENS = 2_000
export const LOCAL_WEB_SEARCH_OUTPUT_MAX_CHARS = 8_000
export const CLOUD_WEB_SEARCH_OUTPUT_MAX_CHARS = 36_000

/** Total chars across ALL web search/fetch tool calls in the latest local turn (~1.4K tokens). */
export const LOCAL_WEB_SEARCH_TURN_MAX_CHARS = 5_500
/** Total chars across ALL web search/fetch tool calls in older turns of history (~375 tokens). */
export const LOCAL_WEB_SEARCH_HISTORY_MAX_CHARS = 1_500
/** Per-search-result snippet cap inside model-bound plain text. */
const LOCAL_SEARCH_SNIPPET_MAX_CHARS = 450

const EXA_SEARCH_TOOLS = new Set([
  'web_search_exa',
  'web_search_advanced_exa',
  'web_fetch_exa',
  'get_code_context_exa',
  'crawling_exa',
  'company_research_exa',
  'people_search_exa',
  'deep_search_exa',
])

export function isLocalOllamaTarget(
  providerId: string | undefined | null,
  baseUrl?: string | null
): boolean {
  return isOllamaProvider(providerId) || isLocalOllamaUrl(baseUrl)
}

export function isExaToolName(toolName: string): boolean {
  const normalized = toolName.trim().toLowerCase()
  return EXA_SEARCH_TOOLS.has(normalized) || normalized.includes('exa')
}

export function isWebSearchToolName(toolName: string): boolean {
  const normalized = toolName.trim().toLowerCase()
  return (
    isExaToolName(normalized) ||
    normalized.includes('web_search') ||
    normalized.includes('websearch') ||
    normalized.includes('web_fetch') ||
    normalized.includes('brave_web_search') ||
    normalized.includes('tavily_search') ||
    normalized.includes('serper')
  )
}

/**
 * Clamp Exa MCP search/fetch arguments when running against local Ollama so Exa
 * responds quickly and doesn't scrape 8 full webpages (~32K+ tokens) per call.
 */
export function tuneWebSearchToolArgs(
  toolName: string,
  args: object,
  providerId: string | undefined,
  baseUrl?: string | null
): object {
  if (!isLocalOllamaTarget(providerId, baseUrl) || !isExaToolName(toolName)) {
    return args
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return args
  }
  const next: Record<string, unknown> = { ...(args as Record<string, unknown>) }
  const lower = toolName.trim().toLowerCase()

  if (lower === 'web_search_exa' || lower === 'web_search_advanced_exa') {
    const currentNum = Number(next.numResults)
    if (
      !Number.isFinite(currentNum) ||
      currentNum <= 0 ||
      currentNum > LOCAL_EXA_MAX_RESULTS
    ) {
      next.numResults = LOCAL_EXA_MAX_RESULTS
    }
    const currentChars = Number(next.contextMaxCharacters)
    if (
      !Number.isFinite(currentChars) ||
      currentChars <= 0 ||
      currentChars > LOCAL_EXA_MAX_CONTEXT_CHARS
    ) {
      next.contextMaxCharacters = LOCAL_EXA_MAX_CONTEXT_CHARS
    }
  } else if (lower === 'web_fetch_exa') {
    const currentChars = Number(next.maxCharacters)
    if (
      !Number.isFinite(currentChars) ||
      currentChars <= 0 ||
      currentChars > LOCAL_EXA_MAX_CONTEXT_CHARS
    ) {
      next.maxCharacters = LOCAL_EXA_MAX_CONTEXT_CHARS
    }
    if (
      Array.isArray(next.urls) &&
      next.urls.length > LOCAL_EXA_MAX_FETCH_URLS
    ) {
      next.urls = next.urls.slice(0, LOCAL_EXA_MAX_FETCH_URLS)
    }
  } else if (lower === 'get_code_context_exa') {
    const currentTokens = Number(next.tokensNum)
    if (
      !Number.isFinite(currentTokens) ||
      currentTokens <= 0 ||
      currentTokens > LOCAL_EXA_MAX_CODE_TOKENS
    ) {
      next.tokensNum = LOCAL_EXA_MAX_CODE_TOKENS
    }
  } else if (lower === 'crawling_exa') {
    const currentChars = Number(next.maxCharacters)
    if (
      !Number.isFinite(currentChars) ||
      currentChars <= 0 ||
      currentChars > LOCAL_EXA_MAX_CONTEXT_CHARS
    ) {
      next.maxCharacters = LOCAL_EXA_MAX_CONTEXT_CHARS
    }
  }

  return next
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const note = `\n[… truncated to ${maxChars.toLocaleString('en-US')} chars …]`
  const keep = Math.max(120, maxChars - note.length)
  return text.slice(0, keep).trimEnd() + note
}

function trimInlineSnippet(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (collapsed.length <= maxChars) return collapsed
  return `${collapsed.slice(0, Math.max(40, maxChars - 1)).trimEnd()}…`
}

/**
 * If a tool output text block is a serialized bundled `ToolOutcome` JSON
 * object (`{ status, summary, details: { results | url | title } }`), trim its
 * inner strings while keeping valid JSON so UI presenters still render cards.
 */
function capStructuredToolOutcomeJson(
  text: string,
  maxChars: number
): string | undefined {
  const trimmed = text.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return undefined
  let parsed: Record<string, unknown>
  try {
    const raw = JSON.parse(trimmed)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
    parsed = raw as Record<string, unknown>
  } catch {
    return undefined
  }
  if (typeof parsed.summary !== 'string' && !parsed.details) return undefined

  const details =
    parsed.details &&
    typeof parsed.details === 'object' &&
    !Array.isArray(parsed.details)
      ? { ...(parsed.details as Record<string, unknown>) }
      : undefined

  if (details && Array.isArray(details.results)) {
    const perResultBudget = Math.max(
      200,
      Math.floor((maxChars * 0.45) / Math.max(1, details.results.length))
    )
    details.results = details.results.map((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        return entry
      }
      const record = entry as Record<string, unknown>
      if (typeof record.snippet === 'string' && record.snippet.length > perResultBudget) {
        return {
          ...record,
          snippet: trimInlineSnippet(record.snippet, perResultBudget),
        }
      }
      return record
    })
  }

  const summaryBudget = details && Array.isArray(details.results)
    ? Math.max(400, Math.floor(maxChars * 0.45))
    : Math.max(400, maxChars - 400)
  const summary =
    typeof parsed.summary === 'string' && parsed.summary.length > summaryBudget
      ? truncateText(parsed.summary, summaryBudget)
      : parsed.summary

  const next = {
    ...parsed,
    ...(summary !== undefined ? { summary } : {}),
    ...(details !== undefined ? { details } : {}),
  }
  const serialized = JSON.stringify(next)
  return serialized.length < text.length ? serialized : text
}

/**
 * Cap overly large text payloads returned by web-search MCP tools before
 * storing them. Preserves valid JSON for bundled Exa search/fetch payloads so
 * the UI source cards continue rendering cleanly.
 */
export function capWebSearchToolContent(
  toolName: string,
  content: unknown,
  providerId: string | undefined,
  baseUrl?: string | null
): unknown {
  if (!isWebSearchToolName(toolName)) return content
  const maxChars = isLocalOllamaTarget(providerId, baseUrl)
    ? LOCAL_WEB_SEARCH_OUTPUT_MAX_CHARS
    : CLOUD_WEB_SEARCH_OUTPUT_MAX_CHARS

  if (typeof content === 'string') {
    if (content.length <= maxChars) return content
    return capStructuredToolOutcomeJson(content, maxChars) ?? truncateText(content, maxChars)
  }

  if (!Array.isArray(content)) return content

  let remaining = maxChars
  let changed = false
  const capped: unknown[] = []

  for (const item of content) {
    if (
      item &&
      typeof item === 'object' &&
      'text' in item &&
      typeof (item as { text?: unknown }).text === 'string'
    ) {
      const text = (item as { text: string }).text
      if (remaining <= 0) {
        changed = true
        continue
      }
      if (text.length > remaining) {
        changed = true
        const nextText =
          capStructuredToolOutcomeJson(text, remaining) ??
          truncateText(text, remaining)
        capped.push({
          ...(item as Record<string, unknown>),
          text: nextText,
        })
        remaining = Math.max(0, remaining - nextText.length)
      } else {
        capped.push(item)
        remaining -= text.length
      }
    } else {
      capped.push(item)
    }
  }

  return changed ? capped : content
}

/**
 * Convert a raw web-search / web-fetch tool output into concise, de-duplicated
 * plain text for local LLM consumption (eliminating the duplicate `summary` +
 * `details.results` JSON bloat and JSON escaping overhead).
 */
function renderWebToolTextForModel(rawText: string, maxChars: number): string {
  const trimmed = rawText.trim()
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed) as {
        summary?: unknown
        details?: {
          query?: unknown
          title?: unknown
          url?: unknown
          finalUrl?: unknown
          results?: Array<{ title?: unknown; url?: unknown; snippet?: unknown }>
        }
      }
      const results = parsed.details?.results
      if (Array.isArray(results) && results.length > 0) {
        const snippetCap = Math.min(
          LOCAL_SEARCH_SNIPPET_MAX_CHARS,
          Math.max(160, Math.floor((maxChars - results.length * 90) / results.length))
        )
        const lines = results
          .map((item, idx) => {
            const title =
              typeof item?.title === 'string' && item.title.trim()
                ? item.title.trim()
                : 'Untitled'
            const url = typeof item?.url === 'string' ? item.url.trim() : ''
            const snippet =
              typeof item?.snippet === 'string' && item.snippet.trim()
                ? trimInlineSnippet(item.snippet, snippetCap)
                : ''
            const header = url ? `${idx + 1}. ${title} (${url})` : `${idx + 1}. ${title}`
            return snippet ? `${header}\n${snippet}` : header
          })
          .join('\n\n')
        return truncateText(lines, maxChars)
      }

      if (typeof parsed.summary === 'string' && parsed.summary.trim()) {
        const title =
          typeof parsed.details?.title === 'string' && parsed.details.title.trim()
            ? parsed.details.title.trim()
            : ''
        const url =
          typeof parsed.details?.finalUrl === 'string'
            ? parsed.details.finalUrl.trim()
            : typeof parsed.details?.url === 'string'
              ? parsed.details.url.trim()
              : ''
        const header =
          title && url ? `${title} (${url})\n` : title ? `${title}\n` : url ? `${url}\n` : ''
        return truncateText(`${header}${parsed.summary.trim()}`, maxChars)
      }
    } catch {
      // Fall through to plain text truncation.
    }
  }
  return truncateText(trimmed, maxChars)
}

function projectWebOutputToPlainText(output: unknown, maxChars: number): string {
  if (typeof output === 'string') {
    return renderWebToolTextForModel(output, maxChars)
  }
  if (Array.isArray(output)) {
    const blocks = output
      .map((item) => {
        if (typeof item === 'string') return item
        if (
          item &&
          typeof item === 'object' &&
          'text' in item &&
          typeof (item as { text?: unknown }).text === 'string'
        ) {
          return (item as { text: string }).text
        }
        return ''
      })
      .filter((s) => s.trim().length > 0)

    if (blocks.length === 0) return ''
    const perBlock = Math.max(300, Math.floor(maxChars / blocks.length))
    const combined = blocks
      .map((block) => renderWebToolTextForModel(block, perBlock))
      .join('\n\n---\n\n')
    return truncateText(combined, maxChars)
  }
  if (output && typeof output === 'object') {
    return truncateText(JSON.stringify(output), maxChars)
  }
  return String(output ?? '')
}

function extractToolNameFromPart(part: { type: string; toolName?: unknown }): string | null {
  if (part.type === 'dynamic-tool' && typeof part.toolName === 'string') {
    return part.toolName
  }
  if (part.type.startsWith('tool-')) {
    return part.type.slice('tool-'.length)
  }
  return null
}

/**
 * Project web-search and web-fetch tool outputs into compact, de-duplicated
 * plain text right before sending to a local Ollama model. Enforces a shared
 * character budget across all web calls in each assistant turn so parallel
 * searches/fetches never blow up local prompt-eval time.
 *
 * UI messages are never mutated — only the model-bound copy is compacted.
 */
export function webSearchOutputsForModel(
  messages: UIMessage[],
  options: { providerId: string | undefined; baseUrl?: string | null }
): UIMessage[] {
  if (!isLocalOllamaTarget(options.providerId, options.baseUrl)) {
    return messages
  }

  // Locate the most recent assistant message that contains a web tool output.
  let latestWebAssistantIndex = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg.role !== 'assistant' || !Array.isArray(msg.parts)) continue
    const hasWebTool = msg.parts.some((part) => {
      const name = extractToolNameFromPart(part as { type: string; toolName?: unknown })
      return name !== null && isWebSearchToolName(name) && 'output' in part && part.output !== undefined
    })
    if (hasWebTool) {
      latestWebAssistantIndex = i
      break
    }
  }

  if (latestWebAssistantIndex === -1) return messages

  let changed = false
  const next = messages.map((message, index) => {
    if (message.role !== 'assistant' || !Array.isArray(message.parts)) {
      return message
    }
    const webPartIndices: number[] = []
    message.parts.forEach((part, partIdx) => {
      const name = extractToolNameFromPart(part as { type: string; toolName?: unknown })
      if (
        name !== null &&
        isWebSearchToolName(name) &&
        'output' in part &&
        part.output !== undefined
      ) {
        webPartIndices.push(partIdx)
      }
    })
    if (webPartIndices.length === 0) return message

    const turnBudget =
      index === latestWebAssistantIndex
        ? LOCAL_WEB_SEARCH_TURN_MAX_CHARS
        : LOCAL_WEB_SEARCH_HISTORY_MAX_CHARS
    const perCallBudget = Math.max(
      400,
      Math.floor(turnBudget / webPartIndices.length)
    )

    let remaining = turnBudget
    let partsChanged = false
    const parts = message.parts.map((part, partIdx) => {
      if (!webPartIndices.includes(partIdx)) return part
      const rawOutput = (part as { output: unknown }).output
      const budget = Math.max(
        200,
        Math.min(perCallBudget, remaining)
      )
      const projected = projectWebOutputToPlainText(rawOutput, budget)
      remaining = Math.max(0, remaining - projected.length)
      if (projected === rawOutput) return part
      partsChanged = true
      return { ...part, output: projected }
    })

    if (!partsChanged) return message
    changed = true
    return { ...message, parts } as UIMessage
  })

  return changed ? next : messages
}
