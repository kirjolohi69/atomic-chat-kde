import { describe, expect, it } from 'vitest'
import {
  hasOllamaNativeOnlySampling,
  ollamaChatChunkToOpenAiEvents,
  openAiBodyToOllamaChatBody,
  resolveExplicitSamplingForProvider,
  samplingKeysForProvider,
} from '../ollama-sampling'

describe('ollama-sampling', () => {
  it('returns empty overrides when sampling is on Auto (overridden=false)', () => {
    expect(
      resolveExplicitSamplingForProvider('ollama', {
        params: { temperature: 0.7, top_k: 20, top_p: 0.8, repeat_penalty: 1.12 },
        overridden: false,
      })
    ).toEqual({})
  })

  it('filters overridden keys per provider and maps repeat_penalty for OpenRouter', () => {
    const sampling = {
      params: {
        temperature: 0.6,
        top_p: 0.9,
        top_k: 32,
        min_p: 0.05,
        repeat_penalty: 1.08,
        presence_penalty: 0.2,
      },
      overridden: true,
    }

    expect(resolveExplicitSamplingForProvider('ollama', sampling)).toEqual({
      temperature: 0.6,
      top_p: 0.9,
      top_k: 32,
      min_p: 0.05,
      repeat_penalty: 1.08,
      presence_penalty: 0.2,
    })

    expect(resolveExplicitSamplingForProvider('openai', sampling)).toEqual({
      temperature: 0.6,
      top_p: 0.9,
      presence_penalty: 0.2,
    })

    expect(resolveExplicitSamplingForProvider('anthropic', sampling)).toEqual({
      temperature: 0.6,
      top_p: 0.9,
      top_k: 32,
    })

    expect(resolveExplicitSamplingForProvider('openrouter', sampling)).toEqual({
      temperature: 0.6,
      top_p: 0.9,
      top_k: 32,
      min_p: 0.05,
      repetition_penalty: 1.08,
      presence_penalty: 0.2,
    })
  })

  it('detects Ollama native-only sampling keys accurately', () => {
    expect(hasOllamaNativeOnlySampling({ temperature: 0.7, top_p: 0.9 })).toBe(false)
    expect(hasOllamaNativeOnlySampling({ top_k: 40 })).toBe(true)
    expect(hasOllamaNativeOnlySampling({ min_p: 0.05 })).toBe(true)
    expect(hasOllamaNativeOnlySampling({ repeat_penalty: 1.1 })).toBe(true)
    expect(samplingKeysForProvider('ollama')).toContain('top_k')
    expect(samplingKeysForProvider('openai')).not.toContain('top_k')
  })

  it('translates OpenAI chat body + sampling options to Ollama /api/chat format', () => {
    const body = openAiBodyToOllamaChatBody(
      {
        model: 'mistral-5-nano:95b-a7b-q4_K_M',
        stream: true,
        max_tokens: 2048,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Look at this' },
              {
                type: 'image_url',
                image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' },
              },
            ],
          },
          {
            role: 'assistant',
            content: '',
            tool_calls: [
              {
                id: 'call_1',
                type: 'function',
                function: { name: 'web_search_exa', arguments: '{"query":"kde"}' },
              },
            ],
          },
          { role: 'tool', tool_call_id: 'call_1', content: 'result text' },
        ],
      },
      { temperature: 0.65, top_k: 30, min_p: 0.02, repeat_penalty: 1.05 },
      { reasoning_effort: 'low' }
    )

    expect(body.model).toBe('mistral-5-nano:95b-a7b-q4_K_M')
    expect(body.think).toBe('low')
    expect(body.options).toEqual({
      temperature: 0.65,
      top_k: 30,
      min_p: 0.02,
      repeat_penalty: 1.05,
      num_predict: 2048,
    })
    const msgs = body.messages as Array<Record<string, unknown>>
    expect(msgs[0]).toEqual({
      role: 'user',
      content: 'Look at this',
      images: ['iVBORw0KGgo='],
    })
    expect(msgs[2]).toEqual({
      role: 'tool',
      content: 'result text',
      tool_call_id: 'call_1',
      tool_name: 'web_search_exa',
    })
  })

  it('converts Ollama NDJSON chat chunks into OpenAI SSE chunks with reasoning, tools, and usage', () => {
    const events = ollamaChatChunkToOpenAiEvents(
      {
        model: 'mistral-5-nano',
        message: {
          role: 'assistant',
          thinking: 'Let me check',
          content: 'Hello',
        },
        done: true,
        done_reason: 'stop',
        prompt_eval_count: 100,
        eval_count: 25,
      },
      'chatcmpl-1',
      1700000000,
      'mistral-5-nano'
    )

    expect(events).toHaveLength(3)
    expect(events[0]).toContain('"reasoning":"Let me check"')
    expect(events[0]).toContain('"content":"Hello"')
    expect(events[1]).toContain('"finish_reason":"stop"')
    expect(events[1]).toContain('"total_tokens":125')
    expect(events[2]).toBe('data: [DONE]\n\n')
  })
})
