import { Channel, invoke } from '@tauri-apps/api/core'

export type AgentTargetKind = 'local_sandbox' | 'remote_vm'
export type FolderAccess = 'ro' | 'rw'

export type GrantedFolder = {
  path: string
  access: FolderAccess
}

export type AgentCapabilitiesConfig = {
  browser: boolean
  subagents: boolean
  github: boolean
  lsp: boolean
  webSearch: boolean
}

export type RemoteVmPublicView = {
  name: string
  baseUrl: string
  hasApiKey: boolean
  allowTurbo: boolean
  defaultTurbo: boolean
  ollamaBaseUrl: string
}

export type AgentEnvironmentPublicView = {
  target: AgentTargetKind
  folders: GrantedFolder[]
  capabilities: AgentCapabilitiesConfig
  remoteVm: RemoteVmPublicView
  hasGithubToken: boolean
  guardOnFailure: 'ask' | 'block' | string
  allowTurbo: boolean
  defaultTurbo: boolean
  bwrapAvailable: boolean
  sandboxWorkspacePath: string
}

export type SaveAgentEnvironmentRequest = {
  target: AgentTargetKind
  folders: GrantedFolder[]
  capabilities: AgentCapabilitiesConfig
  remoteVm: {
    name: string
    baseUrl: string
    apiKey: string
    allowTurbo: boolean
    defaultTurbo: boolean
    ollamaBaseUrl: string
  }
  githubToken: string
  clearRemoteApiKey: boolean
  clearGithubToken: boolean
  guardOnFailure: 'ask' | 'block'
}

export type AtomicAgentStatus = {
  available: boolean
  running: boolean
  binaryPath: string | null
  stateDir: string | null
  version: string | null
  target?: AgentTargetKind
  bwrapAvailable?: boolean
  allowTurbo?: boolean
  defaultTurbo?: boolean
  remoteConfigured?: boolean
  remoteVmName?: string
  sandboxWorkspace?: string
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
  reasoningEffort?: 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
}

export type AtomicAgentCodingMode = 'default' | 'plan' | 'auto' | 'bypass'

export type TurnImageAttachment = {
  name: string
  dataUrl: string
  mimeType: string
}

export type TurnVisionProvider = {
  providerId: string
  baseUrl: string
  apiKey?: string | null
  model: string
  customHeaders?: Record<string, string>
}

export type AtomicAgentRunTurnRequest = {
  threadId: string
  sessionId?: string
  message: string
  workingDir?: string
  projectInstructions?: string
  projectName?: string
  reasoningEffort?: string
  attachments?: TurnImageAttachment[]
  visionProvider?: TurnVisionProvider
}

export type AtomicAgentStreamEnvelope = {
  event: string
  data: unknown
}

export const atomicAgentStatus = () =>
  invoke<AtomicAgentStatus>('atomic_agent_status')

export const getAtomicAgentEnvironment = () =>
  invoke<AgentEnvironmentPublicView>('atomic_agent_get_environment')

export const saveAtomicAgentEnvironment = (
  request: SaveAgentEnvironmentRequest
) =>
  invoke<AgentEnvironmentPublicView>('atomic_agent_save_environment', {
    request,
  })

export const testAtomicAgentRemoteVm = (baseUrl: string, apiKey?: string) =>
  invoke<{
    ok: boolean
    reachable: boolean
    authenticated: boolean
    message: string
  }>('atomic_agent_test_remote_vm', {
    baseUrl,
    apiKey: apiKey ?? null,
  })

export const getAtomicAgentGuardRules = () =>
  invoke<string>('atomic_agent_get_guard_rules')

export const saveAtomicAgentGuardRules = (content: string) =>
  invoke<void>('atomic_agent_save_guard_rules', { content })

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

export type AtomicAgentRewindPreview = {
  id: string
  turnIndex: number
  text: string
  removed: { questions: number; replies: number }
  files: Array<{ path: string; action: 'restore' | 'delete' }>
  notRestorable: Array<{ path: string; reason?: string }>
  incomplete: boolean
  uncovered: Array<{ tool: string; count: number }>
  filesOnly?: boolean
}

export type AtomicAgentRewindResult = {
  id: string
  text: string
  restored: string[]
  deleted: string[]
  failed: Array<{ path: string; error?: string }>
  notRestorable: Array<{ path: string; reason?: string }>
  incomplete: boolean
}

export const previewAtomicAgentRewind = (request: {
  sessionId: string
  priorQuestions: number
  expectText: string
}) =>
  invoke<AtomicAgentRewindPreview>('atomic_agent_rewind_preview', { request })

export const rewindAtomicAgentSession = (request: {
  sessionId: string
  priorQuestions: number
  expectText: string
  files?: boolean
  conversation?: boolean
}) => invoke<AtomicAgentRewindResult>('atomic_agent_rewind', { request })

export const stopAtomicAgent = () => invoke<void>('atomic_agent_stop')
