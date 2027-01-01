import { invoke } from '@tauri-apps/api/core'
import type { ReasoningControls } from '@janhq/core'
import { ModelCapabilities } from '@/types/models'
import type { DiscoveredModel } from '@/services/providers/types'

export type OllamaShowMetadata = {
  capabilities?: string[]
  /** Exact thinking/effort controls reported by Ollama `/api/show`. */
  reasoning?: ReasoningControls
  /** Explicit `num_ctx` in the Modelfile `parameters`, if present. */
  parameterContextLength?: number
  /** Architecture context length from `model_info["*.context_length"]`, if present. */
  modelMaxContextLength?: number
  /** Best context length known from `/api/show` (`num_ctx` first, else model max). */
  contextLength?: number
}

export type OllamaLiveContextResult = {
  contextLength: number
  /**
   * `'ps'` when read from a currently loaded Ollama model (ground truth),
   * `'env'` when read from a local Ollama server's `OLLAMA_CONTEXT_LENGTH`,
   * `'show'` when read from `/api/show` (Modelfile `num_ctx` or native max).
   */
  source: 'ps' | 'env' | 'show'
}

export function isOllamaProvider(providerName: string | undefined | null): boolean {
  return typeof providerName === 'string' && providerName.toLowerCase() === 'ollama'
}

/**
 * Derive Ollama's native API root from an OpenAI-compatible base URL.
 * Example: `http://localhost:11434/v1` -> `http://localhost:11434`.
 */
export function ollamaApiRoot(baseUrl: string | undefined | null): string | undefined {
  if (!baseUrl) return undefined
  const trimmed = baseUrl.trim().replace(/\/+$/, '')
  if (!trimmed) return undefined
  return trimmed.replace(/\/v1$/i, '')
}

export function isLocalOllamaUrl(baseUrl: string | undefined | null): boolean {
  const root = ollamaApiRoot(baseUrl)
  if (!root) return false
  try {
    const host = new URL(root).hostname.toLowerCase()
    return (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host === '[::1]' ||
      host === '0.0.0.0'
    )
  } catch {
    return false
  }
}

function positiveInt(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.floor(value)
  }
  if (typeof value === 'string') {
    const parsed = Number.parseInt(value.trim(), 10)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return undefined
}

function capToModelMax(
  value: number,
  modelMaxContextLength?: number
): number {
  if (modelMaxContextLength && modelMaxContextLength > 0) {
    return Math.min(value, modelMaxContextLength)
  }
  return value
}

export function resolveOllamaContextLength(args: {
  livePsContext?: number
  show?: OllamaShowMetadata
  envContextLength?: number
  fallback?: number
}): OllamaLiveContextResult | undefined {
  if (args.livePsContext !== undefined) {
    return { contextLength: args.livePsContext, source: 'ps' }
  }
  const modelMax = args.show?.modelMaxContextLength
  if (args.show?.parameterContextLength !== undefined) {
    return {
      contextLength: capToModelMax(args.show.parameterContextLength, modelMax),
      source: 'show',
    }
  }
  if (args.envContextLength !== undefined) {
    return {
      contextLength: capToModelMax(args.envContextLength, modelMax),
      source: 'env',
    }
  }
  if (modelMax !== undefined) {
    return { contextLength: modelMax, source: 'show' }
  }
  if (args.show?.contextLength !== undefined) {
    return { contextLength: args.show.contextLength, source: 'show' }
  }
  if (args.fallback !== undefined) {
    return { contextLength: args.fallback, source: 'show' }
  }
  return undefined
}

/**
 * Parse Ollama's `GET /api/ps` payload into a map of model identifier -> live `context_length`.
 * A loaded model's `context_length` reflects the active runtime window (including `OLLAMA_CONTEXT_LENGTH`).
 */
export function parseOllamaPs(rawText: string): Map<string, number> {
  const result = new Map<string, number>()
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    return result
  }
  if (!parsed || typeof parsed !== 'object') return result
  const models = (parsed as { models?: unknown }).models
  if (!Array.isArray(models)) return result

  for (const entry of models) {
    if (!entry || typeof entry !== 'object') continue
    const record = entry as Record<string, unknown>
    const ctx = positiveInt(record.context_length)
    if (!ctx) continue

    for (const rawName of [record.name, record.model]) {
      if (typeof rawName !== 'string' || !rawName.trim()) continue
      const name = rawName.trim()
      result.set(name, ctx)
      if (name.endsWith(':latest')) {
        result.set(name.slice(0, -':latest'.length), ctx)
      } else if (!name.includes(':')) {
        result.set(`${name}:latest`, ctx)
      }
    }
  }
  return result
}

export function lookupOllamaModelContext(
  runningContexts: ReadonlyMap<string, number>,
  modelId: string
): number | undefined {
  const trimmed = modelId.trim()
  if (!trimmed) return undefined
  const direct = runningContexts.get(trimmed)
  if (direct !== undefined) return direct
  if (trimmed.endsWith(':latest')) {
    return runningContexts.get(trimmed.slice(0, -':latest'.length))
  }
  if (!trimmed.includes(':')) {
    return runningContexts.get(`${trimmed}:latest`)
  }
  return undefined
}

const OLLAMA_OFF_THINKING_VALUES = new Set([
  'off',
  'none',
  'disabled',
  'no_think',
  'nothink',
])

const OLLAMA_EFFORT_ORDER: Record<string, number> = {
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
}

function normalizeOllamaEffortValue(raw: string): string | undefined {
  const lower = raw.trim().toLowerCase()
  if (!lower || OLLAMA_OFF_THINKING_VALUES.has(lower)) return undefined
  if (lower === 'ultra') return 'max'
  if (lower in OLLAMA_EFFORT_ORDER) return lower
  return undefined
}

/**
 * Convert Ollama's `/api/show` `thinking` descriptor (`{ values, default }`)
 * and `capabilities` list into Atomic Chat's `ReasoningControls`.
 *
 * Examples from Ollama renderers:
 * - Qwen4: `{ values: [false, "off", "low", "high", "xhigh"] }`
 *   -> Off, Low, High, Extra High.
 * - GLM 5.3: `{ values: ["low", "high", "max"] }`
 *   -> Low, High, Max (cannot disable).
 * - Gemma 4 / Qwen 3.5: `{ values: [false, true] }`
 *   -> Off, High (boolean on/off toggle).
 * - Non-thinking model: `{ values: [false] }` or capabilities without `"thinking"`
 *   -> `{ supportsThinking: false }`.
 */
export function parseOllamaThinking(
  rawThinking: unknown,
  hasThinkingCapability: boolean,
  sawCapabilitiesField: boolean
): ReasoningControls | undefined {
  if (rawThinking && typeof rawThinking === 'object' && !Array.isArray(rawThinking)) {
    const rawValues = (rawThinking as { values?: unknown }).values
    if (Array.isArray(rawValues) && rawValues.length > 0) {
      let hasOff = false
      let hasTrue = false
      const named = new Set<string>()

      for (const value of rawValues) {
        if (value === false) {
          hasOff = true
        } else if (value === true) {
          hasTrue = true
        } else if (typeof value === 'string') {
          const lower = value.trim().toLowerCase()
          if (OLLAMA_OFF_THINKING_VALUES.has(lower)) {
            hasOff = true
          } else {
            const effort = normalizeOllamaEffortValue(lower)
            if (effort) named.add(effort)
          }
        }
      }

      if (named.size > 0) {
        const effortValues = Array.from(named).sort(
          (a, b) => (OLLAMA_EFFORT_ORDER[a] ?? 99) - (OLLAMA_EFFORT_ORDER[b] ?? 99)
        )
        return {
          supportsThinking: true,
          canDisable: hasOff,
          effortKwarg: 'reasoning_effort',
          effortValues,
          ...(hasOff ? { offValue: 'none' } : {}),
        }
      }

      if (hasTrue) {
        return {
          supportsThinking: true,
          canDisable: hasOff,
          effortKwarg: 'reasoning_effort',
          effortValues: ['high'],
          ...(hasOff ? { offValue: 'none' } : {}),
        }
      }

      return { supportsThinking: false }
    }
  }

  if (hasThinkingCapability) {
    return {
      supportsThinking: true,
      canDisable: true,
      effortKwarg: 'reasoning_effort',
      effortValues: ['low', 'medium', 'high'],
      offValue: 'none',
    }
  }

  if (sawCapabilitiesField) {
    return { supportsThinking: false }
  }

  return undefined
}

/**
 * Parse Ollama's `POST /api/show` payload for model capabilities (vision, tools,
 * completion, embeddings, thinking), supported reasoning effort levels, and
 * context length (`num_ctx` parameter or `model_info`).
 */
export function parseOllamaShow(rawText: string): OllamaShowMetadata | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    return undefined
  }
  if (!parsed || typeof parsed !== 'object') return undefined
  const record = parsed as Record<string, unknown>

  const caps = new Set<string>()
  const rawCaps = record.capabilities
  let sawCapabilitiesField = false
  let hasThinkingCapability = false
  if (Array.isArray(rawCaps)) {
    sawCapabilitiesField = true
    for (const item of rawCaps) {
      if (typeof item !== 'string') continue
      const normalized = item.trim().toLowerCase()
      if (normalized === 'completion') caps.add(ModelCapabilities.COMPLETION)
      else if (normalized === 'vision') caps.add(ModelCapabilities.VISION)
      else if (normalized === 'tools') caps.add(ModelCapabilities.TOOLS)
      else if (normalized === 'thinking' || normalized === 'reasoning') {
        hasThinkingCapability = true
        caps.add('reasoning')
      } else if (normalized === 'embedding' || normalized === 'embeddings') {
        caps.add(ModelCapabilities.EMBEDDINGS)
      }
    }
  }

  const reasoning = parseOllamaThinking(
    record.thinking,
    hasThinkingCapability,
    sawCapabilitiesField
  )
  if (reasoning?.supportsThinking) {
    caps.add('reasoning')
  }

  // Fallback vision detection for Ollama models or older Ollama builds that
  // expose projector/vision metadata without populating `capabilities`.
  const projectorInfo = record.projector_info
  if (
    projectorInfo &&
    typeof projectorInfo === 'object' &&
    Object.keys(projectorInfo as Record<string, unknown>).length > 0
  ) {
    caps.add(ModelCapabilities.VISION)
  }

  const modelInfo = record.model_info
  let modelMaxContextLength: number | undefined
  if (modelInfo && typeof modelInfo === 'object') {
    for (const [key, value] of Object.entries(modelInfo as Record<string, unknown>)) {
      const lower = key.toLowerCase()
      if (
        lower.includes('.vision.') ||
        lower.startsWith('clip.') ||
        lower.includes('mmproj')
      ) {
        caps.add(ModelCapabilities.VISION)
        continue
      }
      if (lower.endsWith('.context_length')) {
        const ctx = positiveInt(value)
        if (ctx !== undefined) {
          modelMaxContextLength = ctx
        }
      }
    }
  }

  let parameterContextLength: number | undefined
  if (typeof record.parameters === 'string') {
    for (const line of record.parameters.split(/\r?\n/)) {
      const match = line.trim().match(/^num_ctx\s+(\d+)\b/i)
      if (match) {
        parameterContextLength = positiveInt(match[1])
      }
    }
  }

  if (caps.size > 0 && !caps.has(ModelCapabilities.EMBEDDINGS)) {
    caps.add(ModelCapabilities.COMPLETION)
  }

  const contextLength =
    parameterContextLength !== undefined
      ? capToModelMax(parameterContextLength, modelMaxContextLength)
      : modelMaxContextLength
  const capabilities =
    sawCapabilitiesField || caps.size > 0 ? Array.from(caps) : undefined

  if (
    capabilities === undefined &&
    reasoning === undefined &&
    contextLength === undefined
  ) {
    return undefined
  }

  return {
    ...(capabilities !== undefined ? { capabilities } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(parameterContextLength !== undefined ? { parameterContextLength } : {}),
    ...(modelMaxContextLength !== undefined ? { modelMaxContextLength } : {}),
    ...(contextLength !== undefined ? { contextLength } : {}),
  }
}

export function buildOllamaAuthHeaders(
  provider: Pick<ModelProvider, 'api_key' | 'custom_header'>
): Record<string, string> {
  const headers: Record<string, string> = {}
  if (provider.api_key) {
    headers.Authorization = `Bearer ${provider.api_key}`
  }
  if (provider.custom_header) {
    for (const h of provider.custom_header) {
      if (h.header && h.value) headers[h.header] = h.value
    }
  }
  return headers
}

export async function fetchLocalOllamaEnvContextLength(
  baseUrl: string | undefined
): Promise<number | undefined> {
  if (!isLocalOllamaUrl(baseUrl)) return undefined
  try {
    const value = await invoke<number | null>('get_local_ollama_context_length')
    return positiveInt(value)
  } catch {
    return undefined
  }
}

export async function fetchOllamaRunningContexts(
  baseUrl: string | undefined,
  headers: Record<string, string> = {}
): Promise<Map<string, number>> {
  const root = ollamaApiRoot(baseUrl)
  if (!root) return new Map()
  try {
    const rawText = await invoke<string>('get_local_http', {
      url: `${root}/api/ps`,
      headers,
      timeoutSecs: 5,
    })
    return parseOllamaPs(rawText)
  } catch {
    return new Map()
  }
}

export async function fetchOllamaModelShow(
  baseUrl: string | undefined,
  modelId: string,
  headers: Record<string, string> = {}
): Promise<OllamaShowMetadata | undefined> {
  const root = ollamaApiRoot(baseUrl)
  if (!root || !modelId) return undefined
  try {
    const rawText = await invoke<string>('post_local_http', {
      url: `${root}/api/show`,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ model: modelId }),
      timeoutSecs: 5,
    })
    return parseOllamaShow(rawText)
  } catch {
    return undefined
  }
}

/**
 * Enrich discovered Ollama models with native `/api/ps` (live loaded context
 * length), local `OLLAMA_CONTEXT_LENGTH` when idle, and `/api/show`
 * (capabilities like vision/tools + Modelfile/trained context length).
 * Non-fatal: models always pass through even if native calls fail.
 */
export async function enrichOllamaModels(
  provider: Pick<ModelProvider, 'provider' | 'base_url' | 'api_key' | 'custom_header'>,
  models: DiscoveredModel[],
  headers?: Record<string, string>
): Promise<DiscoveredModel[]> {
  if (!isOllamaProvider(provider.provider) || !provider.base_url || models.length === 0) {
    return models
  }
  const authHeaders = headers ?? buildOllamaAuthHeaders(provider)
  const [runningContexts, envContextLength, showResults] = await Promise.all([
    fetchOllamaRunningContexts(provider.base_url, authHeaders),
    fetchLocalOllamaEnvContextLength(provider.base_url),
    Promise.allSettled(
      models.map((m) => fetchOllamaModelShow(provider.base_url, m.id, authHeaders))
    ),
  ])

  return models.map((model, index) => {
    const showResult = showResults[index]
    const show =
      showResult && showResult.status === 'fulfilled' ? showResult.value : undefined
    const livePsContext = lookupOllamaModelContext(runningContexts, model.id)
    const resolved = resolveOllamaContextLength({
      livePsContext,
      show,
      envContextLength,
      fallback: model.contextLength,
    })
    const capabilities = show?.capabilities ?? model.capabilities
    const reasoning = show?.reasoning ?? model.reasoning

    return {
      ...model,
      ...(resolved?.contextLength !== undefined
        ? { contextLength: resolved.contextLength }
        : {}),
      ...(capabilities !== undefined ? { capabilities } : {}),
      ...(reasoning !== undefined ? { reasoning } : {}),
    }
  })
}

/**
 * Query Ollama for a single model's active context window:
 * 1. `GET /api/ps` — exact runtime `context_length` of a currently loaded model.
 * 2. Modelfile `num_ctx` from `POST /api/show`.
 * 3. Local `ollama serve` process `OLLAMA_CONTEXT_LENGTH` (capped at model max).
 * 4. Model architecture max context from `POST /api/show`.
 */
export async function fetchOllamaLiveContextLength(
  provider: Pick<ModelProvider, 'provider' | 'base_url' | 'api_key' | 'custom_header'> | undefined,
  modelId: string | undefined
): Promise<OllamaLiveContextResult | undefined> {
  if (!provider || !modelId || !isOllamaProvider(provider.provider) || !provider.base_url) {
    return undefined
  }
  const headers = buildOllamaAuthHeaders(provider)
  const runningContexts = await fetchOllamaRunningContexts(provider.base_url, headers)
  const livePsContext = lookupOllamaModelContext(runningContexts, modelId)
  if (livePsContext !== undefined) {
    return { contextLength: livePsContext, source: 'ps' }
  }
  const [show, envContextLength] = await Promise.all([
    fetchOllamaModelShow(provider.base_url, modelId, headers),
    fetchLocalOllamaEnvContextLength(provider.base_url),
  ])
  return resolveOllamaContextLength({ show, envContextLength })
}
