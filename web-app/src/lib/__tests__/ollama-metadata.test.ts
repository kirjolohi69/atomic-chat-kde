import { beforeEach, describe, expect, it, vi } from 'vitest'

const invokeMock = vi.hoisted(() => vi.fn())
vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
}))

import {
  enrichOllamaModels,
  fetchOllamaLiveContextLength,
  isLocalOllamaUrl,
  lookupOllamaModelContext,
  ollamaApiRoot,
  parseOllamaPs,
  parseOllamaShow,
} from '../ollama-metadata'
import { modelFromListing } from '../models'
import { ModelCapabilities } from '@/types/models'

describe('ollama-metadata', () => {
  beforeEach(() => {
    invokeMock.mockReset()
  })

  it('derives the native Ollama API root from OpenAI-compatible base URLs', () => {
    expect(ollamaApiRoot('http://localhost:11434/v1')).toBe(
      'http://localhost:11434'
    )
    expect(ollamaApiRoot('http://127.0.0.1:11434/v1/')).toBe(
      'http://127.0.0.1:11434'
    )
    expect(ollamaApiRoot('http://host:11434/ollama/v1')).toBe(
      'http://host:11434/ollama'
    )
    expect(ollamaApiRoot('http://localhost:11434')).toBe(
      'http://localhost:11434'
    )
  })

  it('detects localhost Ollama base URLs accurately', () => {
    expect(isLocalOllamaUrl('http://localhost:11434/v1')).toBe(true)
    expect(isLocalOllamaUrl('http://127.0.0.1:11434/v1')).toBe(true)
    expect(isLocalOllamaUrl('http://[::1]:11434/v1')).toBe(true)
    expect(isLocalOllamaUrl('http://192.168.1.50:11434/v1')).toBe(false)
    expect(isLocalOllamaUrl('https://ollama.example.com/v1')).toBe(false)
  })

  it('parses live loaded context_length from /api/ps with :latest aliasing', () => {
    const map = parseOllamaPs(
      JSON.stringify({
        models: [
          {
            name: 'gemma4:31b-it-qat',
            model: 'gemma4:31b-it-qat',
            context_length: 32768,
          },
          {
            name: 'qwen4:latest',
            model: 'qwen4:latest',
            context_length: 65536,
          },
        ],
      })
    )
    expect(lookupOllamaModelContext(map, 'gemma4:31b-it-qat')).toBe(32768)
    expect(lookupOllamaModelContext(map, 'qwen4')).toBe(65536)
    expect(lookupOllamaModelContext(map, 'qwen4:latest')).toBe(65536)
  })

  it('extracts vision, tools, thinking levels, num_ctx, and model_info context_length from /api/show', () => {
    const gemma = parseOllamaShow(
      JSON.stringify({
        capabilities: ['completion', 'vision', 'tools'],
        model_info: {
          'gemma4.context_length': 131072,
          'gemma4.vision.image_size': 896,
        },
      })
    )
    expect(gemma).toEqual({
      capabilities: [
        ModelCapabilities.COMPLETION,
        ModelCapabilities.VISION,
        ModelCapabilities.TOOLS,
      ],
      reasoning: { supportsThinking: false },
      modelMaxContextLength: 131072,
      contextLength: 131072,
    })

    // Qwen4 exposes exact named thinking effort levels (off, low, high, xhigh).
    const qwen4 = parseOllamaShow(
      JSON.stringify({
        capabilities: ['completion', 'vision', 'tools', 'thinking'],
        thinking: {
          values: [false, 'off', 'low', 'high', 'xhigh'],
          default: 'high',
        },
        model_info: { 'qwen4.context_length': 262144 },
      })
    )
    expect(qwen4?.capabilities).toContain('reasoning')
    expect(qwen4?.reasoning).toEqual({
      supportsThinking: true,
      canDisable: true,
      effortKwarg: 'reasoning_effort',
      effortValues: ['low', 'high', 'xhigh'],
      offValue: 'none',
    })

    // GLM 5.3 supports low/high/max without Off.
    const glm53 = parseOllamaShow(
      JSON.stringify({
        capabilities: ['completion', 'tools', 'thinking'],
        thinking: { values: ['low', 'high', 'max'], default: 'max' },
      })
    )
    expect(glm53?.reasoning).toEqual({
      supportsThinking: true,
      canDisable: false,
      effortKwarg: 'reasoning_effort',
      effortValues: ['low', 'high', 'max'],
    })

    // Boolean-only thinking model (e.g. Gemma 4) exposes only Off / High.
    const gemmaThink = parseOllamaShow(
      JSON.stringify({
        capabilities: ['completion', 'vision', 'thinking'],
        thinking: { values: [false, true], default: false },
      })
    )
    expect(gemmaThink?.reasoning).toEqual({
      supportsThinking: true,
      canDisable: true,
      effortKwarg: 'reasoning_effort',
      effortValues: ['high'],
      offValue: 'none',
    })

    // Explicit Modelfile `num_ctx` overrides architecture max context (and caps to it).
    const withParam = parseOllamaShow(
      JSON.stringify({
        capabilities: ['completion', 'tools'],
        parameters: 'temperature 0.7\nnum_ctx 40960\n',
        model_info: {
          'qwen3moe.context_length': 262144,
        },
        projector_info: { 'clip.vision.embedding_length': 1152 },
      })
    )
    expect(withParam?.parameterContextLength).toBe(40960)
    expect(withParam?.contextLength).toBe(40960)
    expect(withParam?.capabilities).toContain(ModelCapabilities.VISION)
    expect(withParam?.capabilities).toContain(ModelCapabilities.TOOLS)

    const cappedParam = parseOllamaShow(
      JSON.stringify({
        parameters: 'num_ctx 131072',
        model_info: { 'llama.context_length': 40960 },
      })
    )
    expect(cappedParam?.contextLength).toBe(40960)
  })

  it('enriches Ollama models preferring /api/ps live context, then local OLLAMA_CONTEXT_LENGTH, then /api/show', async () => {
    invokeMock.mockImplementation(
      async (cmd: string, args?: { url?: string; body?: string }) => {
        if (cmd === 'get_local_ollama_context_length') {
          return 131072
        }
        if (cmd === 'get_local_http' && args?.url === 'http://localhost:11434/api/ps') {
          return JSON.stringify({
            models: [{ name: 'qwen4:35b-a3b-q4_K_M', context_length: 49152 }],
          })
        }
        if (cmd === 'post_local_http' && args?.url === 'http://localhost:11434/api/show') {
          const body = JSON.parse(args.body ?? '{}') as { model: string }
          if (body.model === 'qwen4:35b-a3b-q4_K_M') {
            return JSON.stringify({
              capabilities: ['completion', 'vision', 'tools', 'thinking'],
              thinking: {
                values: [false, 'off', 'low', 'high', 'xhigh'],
                default: 'high',
              },
              model_info: { 'qwen4.context_length': 262144 },
            })
          }
          if (body.model === 'mistral-5-nano:latest') {
            return JSON.stringify({
              capabilities: ['completion', 'tools'],
              model_info: { 'mistral5.context_length': 1048576 },
            })
          }
          return JSON.stringify({
            capabilities: ['completion', 'vision'],
            model_info: { 'gemma4.context_length': 32768 },
          })
        }
        throw new Error(`unexpected invoke: ${cmd} ${args?.url}`)
      }
    )

    const enriched = await enrichOllamaModels(
      {
        provider: 'ollama',
        base_url: 'http://localhost:11434/v1',
      },
      [
        { id: 'qwen4:35b-a3b-q4_K_M' },
        { id: 'mistral-5-nano:latest' },
        { id: 'gemma4:31b-it-qat' },
      ]
    )

    // Loaded in /api/ps -> uses live 49152 and Qwen4 thinking levels
    expect(enriched[0]).toEqual({
      id: 'qwen4:35b-a3b-q4_K_M',
      contextLength: 49152,
      capabilities: ['completion', 'vision', 'tools', 'reasoning'],
      reasoning: {
        supportsThinking: true,
        canDisable: true,
        effortKwarg: 'reasoning_effort',
        effortValues: ['low', 'high', 'xhigh'],
        offValue: 'none',
      },
    })
    // Idle with 1M native max -> capped by OLLAMA_CONTEXT_LENGTH=131072
    expect(enriched[1]).toEqual({
      id: 'mistral-5-nano:latest',
      contextLength: 131072,
      capabilities: ['completion', 'tools'],
      reasoning: { supportsThinking: false },
    })
    // Idle with 32K native max -> capped by model max (32768 < 131072)
    expect(enriched[2]).toEqual({
      id: 'gemma4:31b-it-qat',
      contextLength: 32768,
      capabilities: ['completion', 'vision'],
      reasoning: { supportsThinking: false },
    })
  })

  it('fetches live context from /api/ps first, then Modelfile num_ctx, then local OLLAMA_CONTEXT_LENGTH, then /api/show', async () => {
    invokeMock.mockImplementation(async (cmd: string, args?: { url?: string }) => {
      if (cmd === 'get_local_ollama_context_length') {
        return 131072
      }
      if (cmd === 'get_local_http' && args?.url?.endsWith('/api/ps')) {
        return JSON.stringify({ models: [] })
      }
      if (cmd === 'post_local_http' && args?.url?.endsWith('/api/show')) {
        return JSON.stringify({
          model_info: { 'mistral5.context_length': 1048576 },
        })
      }
      throw new Error('unexpected')
    })

    const envCapped = await fetchOllamaLiveContextLength(
      { provider: 'ollama', base_url: 'http://localhost:11434/v1' },
      'mistral-5-nano:latest'
    )
    expect(envCapped).toEqual({ contextLength: 131072, source: 'env' })

    // Remote host does not read local process OLLAMA_CONTEXT_LENGTH
    const remote = await fetchOllamaLiveContextLength(
      { provider: 'ollama', base_url: 'http://192.168.1.50:11434/v1' },
      'mistral-5-nano:latest'
    )
    expect(remote).toEqual({ contextLength: 1048576, source: 'show' })

    // Explicit Modelfile num_ctx takes precedence over server OLLAMA_CONTEXT_LENGTH
    invokeMock.mockImplementation(async (cmd: string, args?: { url?: string }) => {
      if (cmd === 'get_local_ollama_context_length') return 131072
      if (cmd === 'get_local_http' && args?.url?.endsWith('/api/ps')) {
        return JSON.stringify({ models: [] })
      }
      if (cmd === 'post_local_http' && args?.url?.endsWith('/api/show')) {
        return JSON.stringify({
          parameters: 'num_ctx 24576',
          model_info: { 'gemma4.context_length': 131072 },
        })
      }
      throw new Error('unexpected')
    })
    const modelfile = await fetchOllamaLiveContextLength(
      { provider: 'ollama', base_url: 'http://localhost:11434/v1' },
      'gemma4:31b-it-qat'
    )
    expect(modelfile).toEqual({ contextLength: 24576, source: 'show' })

    // Active /api/ps wins over everything
    invokeMock.mockResolvedValueOnce(
      JSON.stringify({
        models: [{ name: 'gemma4:31b-it-qat', context_length: 65536 }],
      })
    )
    const active = await fetchOllamaLiveContextLength(
      { provider: 'ollama', base_url: 'http://localhost:11434/v1' },
      'gemma4:31b-it-qat'
    )
    expect(active).toEqual({ contextLength: 65536, source: 'ps' })
  })

  it('updates capabilities on existing models from discovery unless user configured them manually', () => {
    const autoUpdated = modelFromListing(
      'ollama',
      {
        id: 'gemma4:31b-it-qat',
        contextLength: 32768,
        capabilities: ['completion', 'vision', 'tools'],
      },
      {
        id: 'gemma4:31b-it-qat',
        capabilities: ['completion', 'tools'],
      } as Model
    )
    expect(autoUpdated.capabilities).toEqual(['completion', 'vision', 'tools'])
    expect(autoUpdated.contextLength).toBe(32768)

    const userLocked = modelFromListing(
      'ollama',
      {
        id: 'gemma4:31b-it-qat',
        contextLength: 65536,
        capabilities: ['completion', 'vision', 'tools'],
      },
      {
        id: 'gemma4:31b-it-qat',
        capabilities: ['completion'],
        _userConfiguredCapabilities: true,
      } as Model
    )
    expect(userLocked.capabilities).toEqual(['completion'])
    expect(userLocked.contextLength).toBe(65536)
  })
})
