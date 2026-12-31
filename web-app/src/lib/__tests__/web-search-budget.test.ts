import { describe, expect, it } from 'vitest'
import type { UIMessage } from '@ai-sdk/react'
import {
  capWebSearchToolContent,
  LOCAL_EXA_MAX_CODE_TOKENS,
  LOCAL_EXA_MAX_CONTEXT_CHARS,
  LOCAL_EXA_MAX_FETCH_URLS,
  LOCAL_EXA_MAX_RESULTS,
  LOCAL_WEB_SEARCH_OUTPUT_MAX_CHARS,
  LOCAL_WEB_SEARCH_TURN_MAX_CHARS,
  tuneWebSearchToolArgs,
  webSearchOutputsForModel,
} from '../web-search-budget'

describe('web-search-budget', () => {
  it('tightens Exa search and fetch arguments for local Ollama and local proxy URLs', () => {
    expect(
      tuneWebSearchToolArgs(
        'web_search_exa',
        { query: 'latest kde plasma release' },
        'ollama'
      )
    ).toEqual({
      query: 'latest kde plasma release',
      numResults: LOCAL_EXA_MAX_RESULTS,
      contextMaxCharacters: LOCAL_EXA_MAX_CONTEXT_CHARS,
    })

    // Custom local provider pointing at Ollama / local proxy also gets budgeted.
    expect(
      tuneWebSearchToolArgs(
        'web_fetch_exa',
        {
          urls: ['https://a.example', 'https://b.example', 'https://c.example'],
          maxCharacters: 50_000,
        },
        'custom-local',
        'http://127.0.0.1:11435/v1'
      )
    ).toEqual({
      urls: ['https://a.example', 'https://b.example'].slice(
        0,
        LOCAL_EXA_MAX_FETCH_URLS
      ),
      maxCharacters: LOCAL_EXA_MAX_CONTEXT_CHARS,
    })

    expect(
      tuneWebSearchToolArgs(
        'get_code_context_exa',
        { query: 'tauri ipc', tokensNum: 10_000 },
        'ollama'
      )
    ).toEqual({
      query: 'tauri ipc',
      tokensNum: LOCAL_EXA_MAX_CODE_TOKENS,
    })

    // Respects smaller explicit limits.
    expect(
      tuneWebSearchToolArgs(
        'web_search_exa',
        { query: 'weather', numResults: 2, contextMaxCharacters: 2000 },
        'ollama'
      )
    ).toEqual({
      query: 'weather',
      numResults: 2,
      contextMaxCharacters: 2000,
    })

    // Leaves cloud providers untouched.
    expect(
      tuneWebSearchToolArgs(
        'web_search_exa',
        { query: 'latest kde plasma release' },
        'openrouter',
        'https://openrouter.ai/api/v1'
      )
    ).toEqual({
      query: 'latest kde plasma release',
    })
  })

  it('caps oversized structured Exa JSON without corrupting JSON for UI cards', () => {
    const hugeSnippet = 'detail '.repeat(3000)
    const structuredPayload = JSON.stringify({
      status: 'ok',
      summary: `1. Alpha\nhttps://example.com/a\n${hugeSnippet}`,
      details: {
        provider: 'exa',
        query: 'alpha',
        results: [
          { title: 'Alpha', url: 'https://example.com/a', snippet: hugeSnippet },
          { title: 'Beta', url: 'https://example.com/b', snippet: hugeSnippet },
        ],
      },
    })
    const capped = capWebSearchToolContent(
      'web_search_exa',
      [{ type: 'text', text: structuredPayload }],
      'ollama'
    ) as Array<{ type: string; text: string }>

    expect(capped[0].text.length).toBeLessThanOrEqual(
      LOCAL_WEB_SEARCH_OUTPUT_MAX_CHARS + 500
    )
    const reparsed = JSON.parse(capped[0].text) as {
      details?: { results?: Array<{ title: string; url: string }> }
    }
    expect(reparsed.details?.results?.[0].title).toBe('Alpha')
    expect(reparsed.details?.results?.[1].url).toBe('https://example.com/b')

    // Non-search tools are untouched.
    const big = 'A'.repeat(25_000)
    expect(capWebSearchToolContent('read_file', big, 'ollama')).toBe(big)
  })

  it('projects multiple parallel web searches into de-duplicated plain text within a per-turn local budget', () => {
    const makeResultJson = (label: string) =>
      JSON.stringify({
        status: 'ok',
        summary: `1. ${label} Headline\nhttps://example.com/${label}\n${`${label} `.repeat(1000)}`,
        details: {
          provider: 'exa',
          query: label,
          results: Array.from({ length: 4 }, (_, i) => ({
            title: `${label} Result ${i + 1}`,
            url: `https://example.com/${label}/${i + 1}`,
            snippet: `${label} body text `.repeat(400),
          })),
        },
      })

    const messages: UIMessage[] = [
      {
        id: 'u1',
        role: 'user',
        parts: [{ type: 'text', text: 'old question' }],
      },
      {
        id: 'a1',
        role: 'assistant',
        parts: [
          {
            type: 'tool-web_search_exa',
            toolCallId: 'old-1',
            state: 'output-available',
            input: { query: 'old' },
            output: [{ type: 'text', text: makeResultJson('old') }],
          } as never,
          { type: 'text', text: 'Old answer' },
        ],
      },
      {
        id: 'u2',
        role: 'user',
        parts: [{ type: 'text', text: 'new question' }],
      },
      {
        id: 'a2',
        role: 'assistant',
        parts: [
          {
            type: 'tool-web_search_exa',
            toolCallId: 'call-1',
            state: 'output-available',
            input: { query: 'first' },
            output: [{ type: 'text', text: makeResultJson('first') }],
          } as never,
          {
            type: 'tool-web_search_exa',
            toolCallId: 'call-2',
            state: 'output-available',
            input: { query: 'second' },
            output: [{ type: 'text', text: makeResultJson('second') }],
          } as never,
          {
            type: 'tool-web_search_exa',
            toolCallId: 'call-3',
            state: 'output-available',
            input: { query: 'third' },
            output: [{ type: 'text', text: makeResultJson('third') }],
          } as never,
        ],
      },
    ]

    const projectedBeforeRound2 = webSearchOutputsForModel(messages.slice(0, 2), {
      providerId: 'ollama',
      baseUrl: 'http://127.0.0.1:11434/v1',
    })
    const projected = webSearchOutputsForModel(messages, {
      providerId: 'ollama',
      baseUrl: 'http://127.0.0.1:11434/v1',
    })

    // Latest turn total across all 3 parallel search calls fits within LOCAL_WEB_SEARCH_TURN_MAX_CHARS.
    const latestParts = projected[3].parts as Array<{ output?: unknown }>
    const latestTotalChars = latestParts.reduce(
      (sum, part) => sum + (typeof part.output === 'string' ? part.output.length : 0),
      0
    )
    expect(latestTotalChars).toBeGreaterThan(200)
    expect(latestTotalChars).toBeLessThanOrEqual(LOCAL_WEB_SEARCH_TURN_MAX_CHARS)
    // Projected output is clean plain text (no raw JSON wrapper), preserving URLs.
    expect(String(latestParts[0].output)).toContain('https://example.com/first/1')
    expect(String(latestParts[0].output)).not.toContain('"details":')

    // Earlier turn MUST remain byte-identical after round 2 is appended so
    // llama.cpp keeps 100% KV-cache prefix hits across multi-step tool loops.
    const oldPartBefore = (projectedBeforeRound2[1].parts[0] as { output?: unknown }).output
    const oldPartAfter = (projected[1].parts[0] as { output?: unknown }).output
    expect(oldPartAfter).toBe(oldPartBefore)
    expect(String(oldPartAfter).length).toBeLessThanOrEqual(
      LOCAL_WEB_SEARCH_TURN_MAX_CHARS
    )

    // Cloud providers are left completely untouched.
    expect(
      webSearchOutputsForModel(messages, {
        providerId: 'openrouter',
        baseUrl: 'https://openrouter.ai/api/v1',
      })
    ).toBe(messages)
  })
})
