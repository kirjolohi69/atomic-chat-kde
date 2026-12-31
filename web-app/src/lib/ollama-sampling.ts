import { ollamaApiRoot } from './ollama-metadata'
import type { ResolvedSamplingParams } from './samplingParams'

export type SamplingKey =
  | 'temperature'
  | 'top_p'
  | 'top_k'
  | 'min_p'
  | 'repeat_penalty'
  | 'presence_penalty'
  | 'frequency_penalty'

const ALL_LOCAL_SAMPLING_KEYS: readonly SamplingKey[] = [
  'temperature',
  'top_p',
  'top_k',
  'min_p',
  'repeat_penalty',
  'presence_penalty',
  'frequency_penalty',
]

const ANTHROPIC_OR_GOOGLE_KEYS: readonly SamplingKey[] = [
  'temperature',
  'top_p',
  'top_k',
]

const OPENAI_STANDARD_KEYS: readonly SamplingKey[] = [
  'temperature',
  'top_p',
  'presence_penalty',
  'frequency_penalty',
]

const OLLAMA_NATIVE_ONLY_KEYS = new Set<string>([
  'top_k',
  'min_p',
  'repeat_penalty',
])

/**
 * Which sampling controls are meaningful and safe for a given provider.
 * Every knob defaults to Auto (omitted from the request body) until the user
 * explicitly overrides it.
 */
export function samplingKeysForProvider(
  providerId: string | undefined | null
): SamplingKey[] {
  const id = (providerId ?? '').trim().toLowerCase()
  if (!id || id === 'ollama' || id === 'openrouter' || id === 'orcarouter') {
    return [...ALL_LOCAL_SAMPLING_KEYS]
  }
  if (id === 'anthropic' || id === 'google' || id === 'gemini') {
    return [...ANTHROPIC_OR_GOOGLE_KEYS]
  }
  if (
    id === 'openai' ||
    id === 'chatgpt' ||
    id === 'xai' ||
    id === 'groq' ||
    id === 'mistral' ||
    id === 'deepseek' ||
    id === 'azure' ||
    id === 'perplexity' ||
    id === 'moonshot' ||
    id === 'minimax' ||
    id === 'cohere' ||
    id === 'together' ||
    id === 'fireworks'
  ) {
    return [...OPENAI_STANDARD_KEYS]
  }
  // Custom OpenAI-compatible endpoints (e.g. llama-server, vLLM, local proxies)
  return [...ALL_LOCAL_SAMPLING_KEYS]
}

/**
 * Extract ONLY explicitly overridden numeric sampling parameters for Ollama or
 * Cloud providers. When `sampling.overridden` is false (the Auto default),
 * returns `{}` so Ollama uses each model's own Modelfile/GGUF defaults and
 * cloud APIs use their own defaults.
 */
export function resolveExplicitSamplingForProvider(
  providerId: string | undefined | null,
  sampling: ResolvedSamplingParams
): Record<string, number> {
  if (!sampling.overridden) return {}
  const id = (providerId ?? '').trim().toLowerCase()
  const allowed = samplingKeysForProvider(id)
  const out: Record<string, number> = {}

  for (const key of allowed) {
    const raw = sampling.params[key]
    if (typeof raw !== 'number' || !Number.isFinite(raw)) continue
    if (
      key === 'repeat_penalty' &&
      (id === 'openrouter' || id === 'orcarouter')
    ) {
      out.repetition_penalty = raw
    } else {
      out[key] = raw
    }
  }
  return out
}

/**
 * Ollama's `/v1/chat/completions` accepts `temperature`, `top_p`,
 * `presence_penalty`, `frequency_penalty`, and `max_tokens`, but silently
 * ignores `top_k`, `min_p`, and `repeat_penalty`. When any of those three are
 * explicitly overridden away from Auto, we route through Ollama's native
 * `/api/chat` endpoint with `options: { ... }` so they genuinely take effect.
 */
export function hasOllamaNativeOnlySampling(
  params: Record<string, unknown>
): boolean {
  for (const key of OLLAMA_NATIVE_ONLY_KEYS) {
    const v = params[key]
    if (typeof v === 'number' && Number.isFinite(v)) {
      return true
    }
  }
  return false
}

type OpenAIMessage = {
  role?: string
  content?: unknown
  tool_calls?: Array<{
    id?: string
    type?: string
    function?: { name?: string; arguments?: string }
  }>
  tool_call_id?: string
  name?: string
}

function stripDataUrlPrefix(url: string): string | null {
  const match = /^data:image\/[^;]+;base64,(.+)$/i.exec(url.trim())
  return match ? match[1] : null
}

function parseJsonObjectSafe(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>
  }
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      /* keep empty fallback */
    }
  }
  return {}
}

/**
 * Convert an OpenAI `/v1/chat/completions` payload into an Ollama native
 * `/api/chat` request payload preserving tools, images, reasoning, and all
 * `options` (`top_k`, `min_p`, `repeat_penalty`, `temperature`, `top_p`, etc.).
 */
export function openAiBodyToOllamaChatBody(
  body: Record<string, unknown>,
  explicitSampling: Record<string, unknown>,
  reasoningOverride: Record<string, unknown> = {}
): Record<string, unknown> {
  const rawMessages = Array.isArray(body.messages)
    ? (body.messages as OpenAIMessage[])
    : []

  // Map tool_call_id -> function name so `role: "tool"` carries `tool_name`.
  const toolCallNames = new Map<string, string>()
  for (const msg of rawMessages) {
    if (Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        if (tc.id && tc.function?.name) {
          toolCallNames.set(tc.id, tc.function.name)
        }
      }
    }
  }

  const messages = rawMessages.map((msg) => {
    const role = msg.role ?? 'user'
    let content = ''
    const images: string[] = []

    if (typeof msg.content === 'string') {
      content = msg.content
    } else if (Array.isArray(msg.content)) {
      const texts: string[] = []
      for (const part of msg.content) {
        if (!part || typeof part !== 'object') continue
        const rec = part as Record<string, unknown>
        if (rec.type === 'text' && typeof rec.text === 'string') {
          texts.push(rec.text)
        } else if (rec.type === 'image_url') {
          const url =
            typeof rec.image_url === 'string'
              ? rec.image_url
              : typeof (rec.image_url as { url?: unknown })?.url === 'string'
                ? ((rec.image_url as { url: string }).url)
                : ''
          const base64 = url ? stripDataUrlPrefix(url) : null
          if (base64) images.push(base64)
        }
      }
      content = texts.join('\n')
    }

    const out: Record<string, unknown> = { role, content }
    if (images.length > 0) out.images = images

    if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      out.tool_calls = msg.tool_calls.map((tc, index) => ({
        ...(tc.id ? { id: tc.id } : {}),
        function: {
          index,
          name: tc.function?.name ?? '',
          arguments: parseJsonObjectSafe(tc.function?.arguments),
        },
      }))
    }
    if (role === 'tool') {
      if (msg.tool_call_id) out.tool_call_id = msg.tool_call_id
      const toolName =
        msg.name ?? (msg.tool_call_id ? toolCallNames.get(msg.tool_call_id) : undefined)
      if (toolName) out.tool_name = toolName
    }
    return out
  })

  const options: Record<string, unknown> = {}
  const optionKeys = [
    'temperature',
    'top_p',
    'top_k',
    'min_p',
    'repeat_penalty',
    'presence_penalty',
    'frequency_penalty',
    'seed',
  ] as const
  for (const key of optionKeys) {
    const val = explicitSampling[key] ?? body[key]
    if (typeof val === 'number' && Number.isFinite(val)) {
      options[key] = val
    }
  }
  const maxTokens = body.max_completion_tokens ?? body.max_tokens
  if (typeof maxTokens === 'number' && Number.isFinite(maxTokens) && maxTokens > 0) {
    options.num_predict = Math.floor(maxTokens)
  }
  if (body.stop !== undefined) {
    options.stop = Array.isArray(body.stop) ? body.stop : [body.stop]
  }

  const out: Record<string, unknown> = {
    model: body.model,
    messages,
    stream: body.stream !== false,
  }
  if (Array.isArray(body.tools) && body.tools.length > 0) {
    out.tools = body.tools
  }
  if (Object.keys(options).length > 0) {
    out.options = options
  }

  // Forward thinking/reasoning preference cleanly to Ollama's native `think` field.
  const effort = reasoningOverride.reasoning_effort ?? body.reasoning_effort
  if (reasoningOverride.think !== undefined) {
    out.think = reasoningOverride.think
  } else if (typeof effort === 'string' && effort.trim()) {
    const lower = effort.trim().toLowerCase()
    out.think = lower === 'none' || lower === 'off' ? false : lower
  }

  return out
}

/**
 * Translate a single Ollama `/api/chat` NDJSON object into one or more OpenAI
 * `chat.completion.chunk` SSE payloads.
 */
export function ollamaChatChunkToOpenAiEvents(
  chunk: Record<string, unknown>,
  completionId: string,
  created: number,
  fallbackModel: string
): string[] {
  const model = typeof chunk.model === 'string' ? chunk.model : fallbackModel
  const message =
    chunk.message && typeof chunk.message === 'object'
      ? (chunk.message as Record<string, unknown>)
      : {}
  const done = chunk.done === true
  const events: string[] = []

  const delta: Record<string, unknown> = {}
  if (typeof message.thinking === 'string' && message.thinking.length > 0) {
    delta.reasoning = message.thinking
  }
  if (typeof message.content === 'string' && message.content.length > 0) {
    delta.content = message.content
  }
  if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
    delta.tool_calls = message.tool_calls.map((rawCall, idx) => {
      const tc = rawCall as {
        id?: string
        function?: { index?: number; name?: string; arguments?: unknown }
      }
      const fn = tc.function ?? {}
      const argsStr =
        typeof fn.arguments === 'string'
          ? fn.arguments
          : JSON.stringify(fn.arguments ?? {})
      return {
        index: typeof fn.index === 'number' ? fn.index : idx,
        id: tc.id || `call_${completionId}_${idx}`,
        type: 'function',
        function: {
          name: fn.name ?? '',
          arguments: argsStr,
        },
      }
    })
  }

  if (Object.keys(delta).length > 0) {
    events.push(
      `data: ${JSON.stringify({
        id: completionId,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [{ index: 0, delta, finish_reason: null }],
      })}\n\n`
    )
  }

  if (done) {
    const hasToolCalls =
      Array.isArray(message.tool_calls) && message.tool_calls.length > 0
    const rawReason =
      typeof chunk.done_reason === 'string' ? chunk.done_reason : 'stop'
    const finishReason = hasToolCalls
      ? 'tool_calls'
      : rawReason === 'length'
        ? 'length'
        : 'stop'

    const promptTokens =
      typeof chunk.prompt_eval_count === 'number' ? chunk.prompt_eval_count : 0
    const completionTokens =
      typeof chunk.eval_count === 'number' ? chunk.eval_count : 0

    events.push(
      `data: ${JSON.stringify({
        id: completionId,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens,
        },
      })}\n\n`
    )
    events.push('data: [DONE]\n\n')
  }

  return events
}

/**
 * Fetch wrapper that intercepts OpenAI `/v1/chat/completions` requests bound
 * for Ollama when native-only sampling overrides (`top_k`, `min_p`,
 * `repeat_penalty`) are set, routes them to Ollama's native `/api/chat` with
 * `options`, and translates the NDJSON response back to OpenAI SSE chunks.
 */
export function createOllamaNativeSamplingFetch(
  baseFetch: typeof fetch,
  providerBaseUrl: string | undefined,
  explicitSampling: Record<string, unknown>,
  reasoningOverride: Record<string, unknown> = {}
): typeof fetch {
  const apiRoot = ollamaApiRoot(providerBaseUrl)
  if (!apiRoot) return baseFetch
  const nativeChatUrl = `${apiRoot}/api/chat`

  return async (
    input: RequestInfo | URL,
    init?: RequestInit
  ): Promise<Response> => {
    const bodyText = typeof init?.body === 'string' ? init.body : ''
    if (!bodyText) return baseFetch(input, init)

    let parsedBody: Record<string, unknown>
    try {
      parsedBody = JSON.parse(bodyText) as Record<string, unknown>
    } catch {
      return baseFetch(input, init)
    }

    const ollamaBody = openAiBodyToOllamaChatBody(
      parsedBody,
      explicitSampling,
      reasoningOverride
    )
    const fallbackModel =
      typeof parsedBody.model === 'string' ? parsedBody.model : 'ollama'

    const headers = new Headers(init?.headers)
    headers.set('Content-Type', 'application/json')
    headers.delete('Authorization')

    const upstream = await baseFetch(nativeChatUrl, {
      ...init,
      method: 'POST',
      headers,
      body: JSON.stringify(ollamaBody),
    })

    if (!upstream.ok || !upstream.body) {
      return upstream
    }

    const completionId = `chatcmpl-ollama-${Date.now()}`
    const created = Math.floor(Date.now() / 1000)

    if (ollamaBody.stream === false) {
      const json = (await upstream.json()) as Record<string, unknown>
      const msg =
        json.message && typeof json.message === 'object'
          ? (json.message as Record<string, unknown>)
          : {}
      const promptTokens =
        typeof json.prompt_eval_count === 'number' ? json.prompt_eval_count : 0
      const completionTokens =
        typeof json.eval_count === 'number' ? json.eval_count : 0
      const openAiResponse = {
        id: completionId,
        object: 'chat.completion',
        created,
        model: typeof json.model === 'string' ? json.model : fallbackModel,
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: typeof msg.content === 'string' ? msg.content : '',
              ...(typeof msg.thinking === 'string' && msg.thinking
                ? { reasoning: msg.thinking }
                : {}),
            },
            finish_reason: 'stop',
          },
        ],
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens,
        },
      }
      return new Response(JSON.stringify(openAiResponse), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }

    const decoder = new TextDecoder()
    const encoder = new TextEncoder()
    const reader = upstream.body.getReader()
    let buffer = ''

    const sseStream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        while (true) {
          const { done, value } = await reader.read()
          if (done) {
            const tail = buffer.trim()
            if (tail) {
              try {
                const parsed = JSON.parse(tail) as Record<string, unknown>
                for (const ev of ollamaChatChunkToOpenAiEvents(
                  parsed,
                  completionId,
                  created,
                  fallbackModel
                )) {
                  controller.enqueue(encoder.encode(ev))
                }
              } catch {
                /* ignore incomplete trailing frame */
              }
            }
            controller.close()
            return
          }

          buffer += decoder.decode(value, { stream: true })
          let newlineIdx = buffer.indexOf('\n')
          let emitted = false
          while (newlineIdx !== -1) {
            const line = buffer.slice(0, newlineIdx).trim()
            buffer = buffer.slice(newlineIdx + 1)
            if (line) {
              try {
                const parsed = JSON.parse(line) as Record<string, unknown>
                for (const ev of ollamaChatChunkToOpenAiEvents(
                  parsed,
                  completionId,
                  created,
                  fallbackModel
                )) {
                  controller.enqueue(encoder.encode(ev))
                  emitted = true
                }
              } catch {
                /* skip non-JSON heartbeat lines */
              }
            }
            newlineIdx = buffer.indexOf('\n')
          }
          if (emitted) return
        }
      },
      cancel() {
        void reader.cancel()
      },
    })

    return new Response(sseStream, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
      },
    })
  }
}
