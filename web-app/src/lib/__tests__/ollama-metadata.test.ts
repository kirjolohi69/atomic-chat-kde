import { beforeEach, describe, expect, it, vi } from 'vitest'

const invokeMock = vi.hoisted(() => vi.fn())
vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
}))

import {
  enrichOllamaModels,
  fetchOllamaLiveContextLength,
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

  it('extracts vision, tools, num_ctx, and model_info context_length from /api/show', () => {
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
      modelMaxContextLength: 131072,
      contextLength: 131072,
    })

    // Explicit Modelfile `num_ctx` overrides architecture max context.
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
  })

  it('enriches Ollama models preferring /api/ps live context over /api/show', async () => {
    invokeMock.mockImplementation(async (cmd: string, args: { url: string; body?: string }) => {
      if (cmd === 'get_local_http' && args.url === 'http://localhost:11434/api/ps') {
        return JSON.stringify({
          models: [{ name: 'qwen4:35b-a3b-q4_K_M', context_length: 49152 }],
        })
      }
      if (cmd === 'post_local_http' && args.url === 'http://localhost:11434/api/show') {
        const body = JSON.parse(args.body ?? '{}') as { model: string }
        if (body.model === 'qwen4:35b-a3b-q4_K_M') {
          return JSON.stringify({
            capabilities: ['completion', 'vision', 'tools'],
            model_info: { 'qwen4.context_length': 262144 },
          })
        }
        return JSON.stringify({
          capabilities: ['completion', 'vision'],
          model_info: { 'gemma4.context_length': 131072 },
        })
      }
      throw new Error(`unexpected invoke: ${cmd} ${args.url}`)
    })

    const enriched = await enrichOllamaModels(
      {
        provider: 'ollama',
        base_url: 'http://localhost:11434/v1',
      },
      [{ id: 'qwen4:35b-a3b-q4_K_M' }, { id: 'gemma4:31b-it-qat' }]
    )

    expect(enriched[0]).toEqual({
      id: 'qwen4:35b-a3b-q4_K_M',
      contextLength: 49152,
      capabilities: ['completion', 'vision', 'tools'],
    })
    expect(enriched[1]).toEqual({
      id: 'gemma4:31b-it-qat',
      contextLength: 131072,
      capabilities: ['completion', 'vision'],
    })
  })

  it('fetches live context from /api/ps first and falls back to /api/show when idle', async () => {
    invokeMock.mockImplementation(async (cmd: string, args: { url: string }) => {
      if (cmd === 'get_local_http' && args.url.endsWith('/api/ps')) {
        return JSON.stringify({ models: [] })
      }
      if (cmd === 'post_local_http' && args.url.endsWith('/api/show')) {
        return JSON.stringify({
          parameters: 'num_ctx 24576',
          model_info: { 'gemma4.context_length': 131072 },
        })
      }
      throw new Error('unexpected')
    })

    const idle = await fetchOllamaLiveContextLength(
      { provider: 'ollama', base_url: 'http://localhost:11434/v1' },
      'gemma4:31b-it-qat'
    )
    expect(idle).toEqual({ contextLength: 24576, source: 'show' })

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
