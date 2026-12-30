import { Channel, invoke } from '@tauri-apps/api/core'

export type AtomicAgentStatus = {
  available: boolean
  running: boolean
  binaryPath: string | null
  stateDir: string | null
  version: string | null
}

export type AtomicAgentSyncProviderRequest = {
  providerId: string
  baseUrl: string
  apiKey?: string | null
  model: string
  contextWindow?: number
  supportsVision: boolean
  supportsTools: boolean
  customHeaders?: Record<string, string>
}

export type AtomicAgentCodingMode = 'default' | 'plan' | 'auto' | 'bypass'

export type AtomicAgentRunTurnRequest = {
  threadId: string
  sessionId?: string
  message: string
  workingDir?: string
  projectInstructions?: string
  projectName?: string
  reasoningEffort?: string
}

export type AtomicAgentStreamEnvelope = {
  event: string
  data: unknown
}

export const atomicAgentStatus = () =>
  invoke<AtomicAgentStatus>('atomic_agent_status')

export const syncAtomicAgentProvider = (
  request: AtomicAgentSyncProviderRequest
) =>
  invoke<{ providerId: string; model: string }>('atomic_agent_sync_provider', {
    request,
  })

export const setAtomicAgentMode = (
  mode: AtomicAgentCodingMode,
  sessionId?: string
) =>
  invoke<{ ok?: boolean; mode?: string }>('atomic_agent_set_mode', {
    sessionId: sessionId ?? null,
    mode,
  })

export function subscribeAtomicAgentEvents(
  onMessage: (envelope: AtomicAgentStreamEnvelope) => void
) {
  const onEvent = new Channel<AtomicAgentStreamEnvelope>()
  onEvent.onmessage = onMessage
  return invoke<void>('atomic_agent_subscribe_events', { onEvent })
}

export function runAtomicAgentTurn(
  request: AtomicAgentRunTurnRequest,
  onMessage: (envelope: AtomicAgentStreamEnvelope) => void
) {
  const onEvent = new Channel<AtomicAgentStreamEnvelope>()
  onEvent.onmessage = onMessage
  return invoke<{ sessionId: string | null; cancelled: boolean }>(
    'atomic_agent_run_turn',
    { request, onEvent }
  )
}

export const cancelAtomicAgentTurn = (threadId: string) =>
  invoke<void>('atomic_agent_cancel_turn', { threadId })

export const resolveAtomicAgentApproval = (request: {
  approvalId: string
  decision: 'allow-once' | 'allow-in-chat' | 'allow-always' | 'deny'
  reason?: string
}) =>
  invoke<{ resolved: boolean }>('atomic_agent_resolve_approval', { request })

export const answerAtomicAgentQuestion = (request: {
  approvalId: string
  selected?: Array<string | number>
  other?: string
  skip?: boolean
}) => invoke<{ resolved: boolean }>('atomic_agent_answer_question', { request })

export const submitAtomicAgentShellSecret = (request: {
  approvalId: string
  secret: string
}) =>
  invoke<{ resolved: boolean }>('atomic_agent_submit_shell_secret', { request })

export const steerAtomicAgent = (sessionId: string, text: string) =>
  invoke<{ steered?: boolean }>('atomic_agent_steer', { sessionId, text })

export const compactAtomicAgent = (sessionId: string, instructions?: string) =>
  invoke<Record<string, unknown>>('atomic_agent_compact', {
    sessionId,
    instructions: instructions ?? null,
  })

export const getAtomicAgentSession = (sessionId: string) =>
  invoke<Record<string, unknown>>('atomic_agent_get_session', { sessionId })

export const restoreAtomicAgentFile = (request: {
  sessionId: string
  path: string
  priorQuestions: number
  expectText: string
}) =>
  invoke<{ path: string; action: string }>('atomic_agent_restore_file', {
    request,
  })

export const stopAtomicAgent = () => invoke<void>('atomic_agent_stop')
