import { isOllamaProvider } from './ollama-metadata'

/**
 * Exa's hosted MCP server defaults to returning full raw page scrapes for up
 * to 8 results (~30K–50K tokens per search call). On a local Ollama model with
 * partial CPU offload (e.g. 95B MoE), prefilling 32K–50K tokens from a single
 * search takes 4–7 minutes. Tightening request defaults and capping oversized
 * search results keeps local web search fast (~15–25 s) while preserving the
 * top results and URLs.
 */
export const LOCAL_EXA_MAX_RESULTS = 4
export const LOCAL_EXA_MAX_CONTEXT_CHARS = 8_000
export const LOCAL_EXA_MAX_CODE_TOKENS = 3_000
export const LOCAL_WEB_SEARCH_OUTPUT_MAX_CHARS = 12_000
export const CLOUD_WEB_SEARCH_OUTPUT_MAX_CHARS = 36_000

const EXA_SEARCH_TOOLS = new Set([
  'web_search_exa',
  'web_search_advanced_exa',
  'get_code_context_exa',
  'crawling_exa',
  'company_research_exa',
  'people_search_exa',
  'deep_search_exa',
])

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
    normalized.includes('brave_web_search') ||
    normalized.includes('tavily_search') ||
    normalized.includes('serper')
  )
}

/**
 * Clamp Exa MCP search arguments when running against local Ollama so Exa
 * doesn't scrape 8 full webpages (~32K+ tokens) per call.
 */
export function tuneWebSearchToolArgs(
  toolName: string,
  args: object,
  providerId: string | undefined
): object {
  if (!isOllamaProvider(providerId) || !isExaToolName(toolName)) {
    return args
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return args
  }
  const next: Record<string, unknown> = { ...(args as Record<string, unknown>) }
  const lower = toolName.trim().toLowerCase()

  if (lower === 'web_search_exa' || lower === 'web_search_advanced_exa') {
    const currentNum = Number(next.numResults)
    if (!Number.isFinite(currentNum) || currentNum <= 0 || currentNum > LOCAL_EXA_MAX_RESULTS) {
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
  const note = `\n\n[… truncated to ${maxChars.toLocaleString('en-US')} characters to keep inference fast …]`
  const keep = Math.max(256, maxChars - note.length)
  return text.slice(0, keep).trimEnd() + note
}

/**
 * Cap overly large text payloads returned by web-search MCP tools before
 * handing them back to the LLM.
 */
export function capWebSearchToolContent(
  toolName: string,
  content: unknown,
  providerId: string | undefined
): unknown {
  if (!isWebSearchToolName(toolName)) return content
  const maxChars = isOllamaProvider(providerId)
    ? LOCAL_WEB_SEARCH_OUTPUT_MAX_CHARS
    : CLOUD_WEB_SEARCH_OUTPUT_MAX_CHARS

  if (typeof content === 'string') {
    return truncateText(content, maxChars)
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
        capped.push({
          ...(item as Record<string, unknown>),
          text: truncateText(text, remaining),
        })
        remaining = 0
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
