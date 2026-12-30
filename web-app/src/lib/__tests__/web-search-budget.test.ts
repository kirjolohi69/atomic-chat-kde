import { describe, expect, it } from 'vitest'
import {
  capWebSearchToolContent,
  LOCAL_EXA_MAX_CONTEXT_CHARS,
  LOCAL_EXA_MAX_RESULTS,
  LOCAL_WEB_SEARCH_OUTPUT_MAX_CHARS,
  tuneWebSearchToolArgs,
} from '../web-search-budget'

describe('web-search-budget', () => {
  it('tightens default Exa arguments for local Ollama models', () => {
    const tuned = tuneWebSearchToolArgs(
      'web_search_exa',
      { query: 'kde plasma wayland' },
      'ollama'
    ) as Record<string, unknown>

    expect(tuned.query).toBe('kde plasma wayland')
    expect(tuned.numResults).toBe(LOCAL_EXA_MAX_RESULTS)
    expect(tuned.contextMaxCharacters).toBe(LOCAL_EXA_MAX_CONTEXT_CHARS)

    // Preserves smaller explicit limits requested by the model
    const small = tuneWebSearchToolArgs(
      'web_search_exa',
      { query: 'test', numResults: 2, contextMaxCharacters: 3000 },
      'ollama'
    ) as Record<string, unknown>
    expect(small.numResults).toBe(2)
    expect(small.contextMaxCharacters).toBe(3000)

    // Does not clamp cloud providers
    const cloud = tuneWebSearchToolArgs(
      'web_search_exa',
      { query: 'test', numResults: 8 },
      'openrouter'
    ) as Record<string, unknown>
    expect(cloud.numResults).toBe(8)
    expect(cloud.contextMaxCharacters).toBeUndefined()
  })

  it('caps oversized Exa MCP tool content for local Ollama models', () => {
    const huge = 'x'.repeat(130_000)
    const capped = capWebSearchToolContent(
      'web_search_exa',
      [{ type: 'text', text: huge }],
      'ollama'
    ) as Array<{ type: string; text: string }>

    expect(capped).toHaveLength(1)
    expect(capped[0].text.length).toBeLessThanOrEqual(
      LOCAL_WEB_SEARCH_OUTPUT_MAX_CHARS
    )
    expect(capped[0].text).toContain('truncated to')
  })

  it('leaves non-search tools untouched', () => {
    const big = [{ type: 'text', text: 'y'.repeat(50_000) }]
    expect(capWebSearchToolContent('read_file', big, 'ollama')).toBe(big)
  })
})
