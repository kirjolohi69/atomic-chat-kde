import { create } from 'zustand'
import type { UIMessage } from 'ai'
import { ChatCompletionRole, MessageStatus, type ThreadMessage } from '@janhq/core'
import { toast } from 'sonner'

import { useAgentMode } from '@/hooks/useAgentMode'
import { useGeneralSetting } from '@/hooks/useGeneralSetting'
import { useModelProvider } from '@/hooks/useModelProvider'
import { usePrompt } from '@/hooks/usePrompt'
import { useThreads } from '@/hooks/useThreads'
import { getServiceHub } from '@/hooks/useServiceHub'
import type { InitialMessageFile } from '@/hooks/useInitialMessage'
import { renderInstructions } from '@/lib/instructionTemplate'
import {
  convertThreadMessagesToUIMessages,
  extractContentPartsFromUIMessage,
} from '@/lib/messages'
import {
  fetchOllamaLiveContextLength,
  isOllamaProvider,
} from '@/lib/ollama-metadata'
import { modelReasoningEffort } from '@/lib/reasoning-effort'
import { resolveAssistantForThread } from '@/lib/samplingParams'
import {
  applyAtomicAgentTurnEvent,
  backfillAssistantReasoningFromSession,
  buildSyncProviderPayload,
  createEmptyAssistantMessage,
  mapApprovalModeToCodingMode,
  partitionAgentAttachments,
  sessionPayloadToUiMessages,
  stripAtomicAttachedImagesBlock,
  type AtomicAgentApprovalRequest,
  type AtomicAgentPlanItem,
  type AtomicAgentTurnDraft,
} from '@/lib/atomic-agent/events'
import {
  answerAtomicAgentQuestion,
  atomicAgentStatus,
  cancelAtomicAgentTurn,
  compactAtomicAgent,
  getAtomicAgentEnvironment,
  getAtomicAgentSession,
  previewAtomicAgentRewind,
  resolveAtomicAgentApproval,
  rewindAtomicAgentSession,
  runAtomicAgentTurn,
  saveAtomicAgentEnvironment,
  setAtomicAgentMode,
  steerAtomicAgent,
  submitAtomicAgentShellSecret,
  subscribeAtomicAgentEvents,
  syncAtomicAgentProvider,
  type AgentEnvironmentPublicView,
  type AtomicAgentRewindPreview,
  type AtomicAgentStatus,
  type AtomicAgentStreamEnvelope,
  type SaveAgentEnvironmentRequest,
} from '@/services/atomic-agent/tauri'

export type AtomicAgentThreadView = {
  messages: UIMessage[]
  sessionId?: string
  streaming: boolean
  starting: boolean
  compacting: boolean
  status?: string
  error?: string
  plan: AtomicAgentPlanItem[]
  approvals: AtomicAgentApprovalRequest[]
  context: { tokens: number | null; contextWindow: number }
  fileRevision: number
}

export const emptyAtomicAgentView: AtomicAgentThreadView = {
  messages: [],
  streaming: false,
  starting: false,
  compacting: false,
  plan: [],
  approvals: [],
  context: { tokens: null, contextWindow: 0 },
  fileRevision: 0,
}

type AtomicAgentStoreState = {
  status: AtomicAgentStatus | null
  environment: AgentEnvironmentPublicView | null
  eventsSubscribed: boolean
  threads: Record<string, AtomicAgentThreadView>
  sessionToThread: Record<string, string>
  activeThreadId?: string
}

export const useAtomicAgentStore = create<AtomicAgentStoreState>(() => ({
  status: null,
  environment: null,
  eventsSubscribed: false,
  threads: {},
  sessionToThread: {},
  activeThreadId: undefined,
}))

function updateThread(
  threadId: string,
  updater: (prev: AtomicAgentThreadView) => AtomicAgentThreadView
) {
  useAtomicAgentStore.setState((state) => {
    const prev = state.threads[threadId] ?? emptyAtomicAgentView
    return {
      threads: {
        ...state.threads,
        [threadId]: updater(prev),
      },
    }
  })
}

function parseApprovalEnvelope(
  envelope: AtomicAgentStreamEnvelope
): AtomicAgentApprovalRequest | null {
  if (envelope.event !== 'approval_request') return null
  const data = envelope.data
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  const rec = data as Record<string, unknown>
  const approvalId =
    typeof rec.approvalId === 'string' && rec.approvalId
      ? rec.approvalId
      : undefined
  if (!approvalId) return null

  return {
    approvalId,
    sessionId:
      typeof rec.sessionId === 'string' ? rec.sessionId : undefined,
    tool: typeof rec.tool === 'string' ? rec.tool : 'tool',
    category: typeof rec.category === 'string' ? rec.category : 'action',
    reason: typeof rec.reason === 'string' ? rec.reason : '',
    preview: typeof rec.preview === 'string' ? rec.preview : undefined,
    affectedResources: Array.isArray(rec.affectedResources)
      ? rec.affectedResources.filter((v): v is string => typeof v === 'string')
      : undefined,
    commandShape:
      typeof rec.commandShape === 'string' ? rec.commandShape : undefined,
    riskLevel: typeof rec.riskLevel === 'string' ? rec.riskLevel : undefined,
    riskNote: typeof rec.riskNote === 'string' ? rec.riskNote : undefined,
    riskReason: typeof rec.riskReason === 'string' ? rec.riskReason : undefined,
    egress:
      rec.egress && typeof rec.egress === 'object'
        ? (rec.egress as AtomicAgentApprovalRequest['egress'])
        : undefined,
    canAlways: Boolean(rec.canAlways),
    alwaysLabel:
      typeof rec.alwaysLabel === 'string' ? rec.alwaysLabel : undefined,
    canShape:
      rec.canShape !== undefined
        ? Boolean(rec.canShape)
        : Boolean(typeof rec.commandShape === 'string' && rec.commandShape),
    question:
      rec.question && typeof rec.question === 'object'
        ? (rec.question as AtomicAgentApprovalRequest['question'])
        : undefined,
    secretPrompt:
      rec.secretPrompt && typeof rec.secretPrompt === 'object'
        ? (rec.secretPrompt as AtomicAgentApprovalRequest['secretPrompt'])
        : undefined,
  }
}

async function ensureEventsSubscribed(): Promise<void> {
  if (useAtomicAgentStore.getState().eventsSubscribed) return
  useAtomicAgentStore.setState({ eventsSubscribed: true })
  try {
    await subscribeAtomicAgentEvents((envelope) => {
      const approval = parseApprovalEnvelope(envelope)
      if (!approval) return
      const store = useAtomicAgentStore.getState()
      const targetThreadId =
        (approval.sessionId && store.sessionToThread[approval.sessionId]) ||
        store.activeThreadId ||
        Object.keys(store.threads).find((tid) => store.threads[tid]?.streaming)

      if (!targetThreadId) return
      updateThread(targetThreadId, (prev) => {
        if (prev.approvals.some((a) => a.approvalId === approval.approvalId)) {
          return prev
        }
        return {
          ...prev,
          approvals: [...prev.approvals, approval],
        }
      })
    })
  } catch (err) {
    useAtomicAgentStore.setState({ eventsSubscribed: false })
    console.warn('[atomic-agent] failed to subscribe to /api/events:', err)
  }
}

export async function refreshAtomicAgentStatus(): Promise<AtomicAgentStatus> {
  try {
    const status = await atomicAgentStatus()
    useAtomicAgentStore.setState({ status })
    return status
  } catch {
    const fallback: AtomicAgentStatus = {
      available: false,
      running: false,
      binaryPath: null,
      stateDir: null,
      version: null,
    }
    useAtomicAgentStore.setState({ status: fallback })
    return fallback
  }
}

function getStoredAtomicSessionId(threadId: string): string | undefined {
  const thread = useThreads.getState().threads[threadId]
  const agentMeta = thread?.metadata?.agent as
    | { atomicSessionId?: unknown }
    | undefined
  return typeof agentMeta?.atomicSessionId === 'string' &&
    agentMeta.atomicSessionId
    ? agentMeta.atomicSessionId
    : undefined
}

function persistAtomicSessionId(threadId: string, sessionId: string) {
  const threadsState = useThreads.getState()
  const thread = threadsState.threads[threadId]
  if (!thread) return
  const current = getStoredAtomicSessionId(threadId)
  if (current === sessionId) return

  threadsState.updateThread(threadId, {
    metadata: {
      ...thread.metadata,
      agent: {
        cwd: thread.metadata?.agent?.cwd ?? '',
        ...(thread.metadata?.agent ?? {}),
        atomicSessionId: sessionId,
      },
    },
  })
}

async function persistUiMessageToThread(threadId: string, message: UIMessage) {
  try {
    const content = extractContentPartsFromUIMessage(message)
    if (content.length === 0) return
    const threadMessage: ThreadMessage = {
      id: message.id,
      object: 'thread.message',
      thread_id: threadId,
      role:
        message.role === 'user'
          ? ChatCompletionRole.User
          : ChatCompletionRole.Assistant,
      status: MessageStatus.Ready,
      created_at: Date.now(),
      completed_at: Date.now(),
      content,
    }
    await getServiceHub().messages().createMessage(threadMessage)
  } catch (err) {
    console.warn('[atomic-agent] failed to persist message to thread store:', err)
  }
}

/**
 * Re-attach locally persisted image parts (`type: 'file'`) onto server-hydrated
 * user messages by user-message ordinal so screenshots stay visible across app
 * restarts and after Rewind.
 */
function mergePersistedUserImages(
  serverMessages: UIMessage[],
  localMessages: UIMessage[]
): UIMessage[] {
  const localUserImages: UIMessage['parts'][] = []
  for (const msg of localMessages) {
    if (msg.role !== 'user') continue
    const imageParts = msg.parts.filter(
      (part) =>
        part.type === 'file' &&
        typeof (part as { mediaType?: unknown }).mediaType === 'string' &&
        ((part as { mediaType: string }).mediaType).startsWith('image/')
    )
    localUserImages.push(imageParts)
  }
  if (localUserImages.every((parts) => parts.length === 0)) {
    return serverMessages
  }

  let userIdx = 0
  return serverMessages.map((msg) => {
    if (msg.role !== 'user') return msg
    const images = localUserImages[userIdx++] ?? []
    if (images.length === 0) return msg
    const hasImages = msg.parts.some(
      (part) =>
        part.type === 'file' &&
        typeof (part as { mediaType?: unknown }).mediaType === 'string' &&
        ((part as { mediaType: string }).mediaType).startsWith('image/')
    )
    if (hasImages) return msg
    return {
      ...msg,
      parts: [...images, ...msg.parts],
    }
  })
}

async function resolveLiveAgentContextWindow(
  provider: ModelProvider,
  model: Model
): Promise<number | undefined> {
  if (isOllamaProvider(provider.provider)) {
    const live = await fetchOllamaLiveContextLength(provider, model.id)
    if (live && live.contextLength > 0) {
      if (live.source === 'ps' || live.source === 'env') {
        const latestState = useModelProvider.getState()
        const current = latestState.getProviderByName(provider.provider)
        const existing = current?.models.find((m) => m.id === model.id)
        if (current && existing && existing.contextLength !== live.contextLength) {
          latestState.updateProvider(provider.provider, {
            models: current.models.map((m) =>
              m.id === model.id ? { ...m, contextLength: live.contextLength } : m
            ),
          })
        }
      }
      return live.contextLength
    }
  }
  const ctxSetting = Number(model.settings?.ctx_len?.controller_props?.value)
  if (Number.isFinite(ctxSetting) && ctxSetting > 0) return ctxSetting
  if (
    typeof model.contextLength === 'number' &&
    Number.isFinite(model.contextLength) &&
    model.contextLength > 0
  ) {
    return model.contextLength
  }
  return undefined
}

export async function refreshAtomicAgentContextWindow(
  threadId: string
): Promise<number | undefined> {
  const { selectedModel, selectedProvider, getProviderByName } =
    useModelProvider.getState()
  const provider = selectedProvider
    ? getProviderByName(selectedProvider)
    : undefined
  if (!selectedModel || !provider) return undefined
  const liveWindow = await resolveLiveAgentContextWindow(provider, selectedModel)
  if (liveWindow && liveWindow > 0) {
    updateThread(threadId, (prev) => ({
      ...prev,
      context: {
        tokens: prev.context.tokens,
        contextWindow: liveWindow,
      },
    }))
  }
  return liveWindow
}

export async function connectAtomicAgentThread(threadId: string): Promise<void> {
  useAtomicAgentStore.setState({ activeThreadId: threadId })
  const [status, , liveWindow] = await Promise.all([
    refreshAtomicAgentStatus(),
    refreshAtomicAgentEnvironment(),
    refreshAtomicAgentContextWindow(threadId),
  ])
  const existingView = useAtomicAgentStore.getState().threads[threadId]
  const savedSessionId =
    existingView?.sessionId ?? getStoredAtomicSessionId(threadId)

  if (savedSessionId) {
    useAtomicAgentStore.setState((state) => ({
      sessionToThread: { ...state.sessionToThread, [savedSessionId]: threadId },
    }))
    updateThread(threadId, (prev) => ({
      ...prev,
      sessionId: savedSessionId,
    }))
  }

  // Hydrate messages and real context occupancy if this thread hasn't loaded yet.
  if (!existingView || existingView.messages.length === 0) {
    let hydrated = false
    if (savedSessionId && status.available) {
      try {
        const sessionPayload = await getAtomicAgentSession(savedSessionId)
        const { messages, plan, contextTokens, contextWindow } =
          sessionPayloadToUiMessages(sessionPayload)
        if (messages.length > 0 || plan.length > 0 || contextTokens !== null) {
          let mergedMessages = messages
          if (messages.length > 0) {
            try {
              const stored = await getServiceHub().messages().fetchMessages(threadId)
              if (stored && stored.length > 0) {
                const localUi = convertThreadMessagesToUIMessages(stored)
                mergedMessages = mergePersistedUserImages(messages, localUi)
              }
            } catch {
              // Non-fatal: server messages still render without local image cache.
            }
          }
          updateThread(threadId, (prev) => ({
            ...prev,
            messages: mergedMessages.length > 0 ? mergedMessages : prev.messages,
            plan: plan.length > 0 ? plan : prev.plan,
            context: {
              tokens: contextTokens ?? prev.context.tokens,
              contextWindow:
                liveWindow ?? contextWindow ?? prev.context.contextWindow,
            },
          }))
          if (mergedMessages.length > 0) {
            hydrated = true
          }
        }
      } catch {
        // Fall back to Atomic Chat's persisted thread messages below.
      }
    }

    if (!hydrated) {
      try {
        const stored = await getServiceHub().messages().fetchMessages(threadId)
        if (stored && stored.length > 0) {
          const uiMessages = convertThreadMessagesToUIMessages(stored)
          updateThread(threadId, (prev) => ({
            ...prev,
            messages: uiMessages,
          }))
        }
      } catch {
        // Fresh thread with no messages yet.
      }
    }
  } else if (savedSessionId && status.available) {
    // Refresh live context occupancy from the server session even when messages
    // are already in memory (e.g. switching tabs or after Ollama context changed).
    try {
      const sessionPayload = await getAtomicAgentSession(savedSessionId)
      const { contextTokens, contextWindow } =
        sessionPayloadToUiMessages(sessionPayload)
      updateThread(threadId, (prev) => ({
        ...prev,
        context: {
          tokens: contextTokens ?? prev.context.tokens,
          contextWindow:
            liveWindow ?? contextWindow ?? prev.context.contextWindow,
        },
      }))
    } catch {
      // Non-fatal: keep existing view context.
    }
  }

  if (status.available) {
    void ensureEventsSubscribed()
  }
}

export async function refreshAtomicAgentEnvironment(): Promise<AgentEnvironmentPublicView | null> {
  try {
    const env = await getAtomicAgentEnvironment()
    useAtomicAgentStore.setState({ environment: env })
    return env
  } catch {
    return null
  }
}

export async function saveAtomicAgentEnvironmentAndRefresh(
  request: SaveAgentEnvironmentRequest
): Promise<AgentEnvironmentPublicView> {
  const updated = await saveAtomicAgentEnvironment(request)
  useAtomicAgentStore.setState({ environment: updated })
  await refreshAtomicAgentStatus()
  const activeThreadId = useAtomicAgentStore.getState().activeThreadId
  if (activeThreadId) {
    void syncAtomicAgentCodingMode(activeThreadId)
  }
  return updated
}

export async function syncAtomicAgentCodingMode(threadId: string) {
  const { status, environment } = useAtomicAgentStore.getState()
  if (!status?.available) return
  const modes = useAgentMode.getState()
  const explicitApproval = modes.approvalModes[threadId]
  const planMode = Boolean(modes.planModes[threadId])
  const allowTurbo = Boolean(environment?.allowTurbo ?? status.allowTurbo)
  const defaultTurbo = Boolean(environment?.defaultTurbo ?? status.defaultTurbo)
  const codingMode = mapApprovalModeToCodingMode(explicitApproval, planMode, {
    allowTurbo,
    defaultTurbo,
  })
  const sessionId =
    useAtomicAgentStore.getState().threads[threadId]?.sessionId ??
    getStoredAtomicSessionId(threadId)
  try {
    await setAtomicAgentMode(codingMode, sessionId)
  } catch (err) {
    console.warn('[atomic-agent] failed to sync coding mode:', err)
  }
}

export async function sendAtomicAgentMessage(
  threadId: string,
  rawText: string,
  files?: InitialMessageFile[]
): Promise<void> {
  const trimmed = rawText.trim()
  if (!trimmed && (!files || files.length === 0)) return

  // If a turn is already running in this thread, steer it mid-turn!
  const currentView = useAtomicAgentStore.getState().threads[threadId]
  if (currentView?.streaming && currentView.sessionId) {
    try {
      await steerAtomicAgent(currentView.sessionId, trimmed)
      toast.info('Sent steering note to running agent')
      return
    } catch (err) {
      toast.error(
        `Failed to steer agent: ${err instanceof Error ? err.message : String(err)}`
      )
      return
    }
  }

  // Handle `/compact` shortcut cleanly
  if (trimmed === '/compact' && currentView?.sessionId) {
    await compactAtomicAgentThread(threadId)
    return
  }

  const { selectedModel, selectedProvider, getProviderByName } =
    useModelProvider.getState()
  const provider = selectedProvider
    ? getProviderByName(selectedProvider)
    : undefined

  if (!selectedModel || !provider || !provider.base_url) {
    updateThread(threadId, (prev) => ({
      ...prev,
      error: 'Select an Ollama or Cloud model before starting an Atomic Agent task.',
    }))
    return
  }

  const general = useGeneralSetting.getState()
  const resolvedReasoning = modelReasoningEffort(
    provider.provider,
    selectedModel,
    general.disableReasoning,
    general.reasoningBudget
  )
  const syncReasoningEffort:
    | 'none'
    | 'low'
    | 'medium'
    | 'high'
    | 'xhigh'
    | 'max'
    | undefined =
    resolvedReasoning.levels.length === 0
      ? undefined
      : !resolvedReasoning.enabled || !resolvedReasoning.shownLevel
        ? resolvedReasoning.canDisable
          ? 'none'
          : undefined
        : resolvedReasoning.shownLevel

  const liveContextWindow = await resolveLiveAgentContextWindow(
    provider,
    selectedModel
  )
  const syncPayload = buildSyncProviderPayload(
    provider,
    selectedModel,
    liveContextWindow,
    syncReasoningEffort
  )
  const partitioned = partitionAgentAttachments(files, syncPayload.supportsVision)
  for (const warning of partitioned.warnings) {
    toast.warning(warning)
  }

  const fullText = [trimmed, ...partitioned.inlineNotes]
    .filter((s) => s.length > 0)
    .join('\n\n')
    .trim() || (partitioned.images.length > 0 ? 'Inspect the attached image(s).' : '')

  const userParts: UIMessage['parts'] = [
    ...partitioned.images.map((img) => ({
      type: 'file' as const,
      mediaType: img.mimeType,
      url: img.dataUrl,
      filename: img.name,
    })),
    {
      type: 'text',
      text:
        trimmed ||
        (partitioned.images.length > 0
          ? `[${partitioned.images.length} attached image${partitioned.images.length === 1 ? '' : 's'}]`
          : '[Attachment]'),
    },
  ]
  const userMsg: UIMessage = {
    id: `aa-user-${Date.now()}`,
    role: 'user',
    parts: userParts,
    metadata: { createdAt: Date.now() },
  }
  const assistantId = `aa-asst-${Date.now()}`
  const initialAssistant = createEmptyAssistantMessage(assistantId)

  const contextWindow = syncPayload.contextWindow ?? 0

  useAtomicAgentStore.setState({ activeThreadId: threadId })
  updateThread(threadId, (prev) => ({
    ...prev,
    messages: [...prev.messages, userMsg, initialAssistant],
    streaming: true,
    starting: true,
    error: undefined,
    status: 'Starting Atomic Agent…',
    context: {
      tokens: prev.context.tokens,
      contextWindow: contextWindow || prev.context.contextWindow,
    },
  }))

  void persistUiMessageToThread(threadId, userMsg)

  let draft: AtomicAgentTurnDraft = {
    assistantMessage: initialAssistant,
    plan: useAtomicAgentStore.getState().threads[threadId]?.plan ?? [],
    sessionId:
      useAtomicAgentStore.getState().threads[threadId]?.sessionId ??
      getStoredAtomicSessionId(threadId),
    didTouchFiles: false,
  }

  try {
    const env =
      useAtomicAgentStore.getState().environment ??
      (await refreshAtomicAgentEnvironment())
    await syncAtomicAgentProvider(syncPayload)
    await ensureEventsSubscribed()

    const modes = useAgentMode.getState()
    const explicitApproval = modes.approvalModes[threadId]
    const planMode = Boolean(modes.planModes[threadId])
    const codingMode = mapApprovalModeToCodingMode(explicitApproval, planMode, {
      allowTurbo: Boolean(env?.allowTurbo),
      defaultTurbo: Boolean(env?.defaultTurbo),
    })
    await setAtomicAgentMode(codingMode, draft.sessionId)

    const thread = useThreads.getState().threads[threadId]
    const workspace = modes.workspaces[threadId]
    const workingDir =
      workspace?.primaryRoot?.path ||
      (thread?.metadata?.agent as { cwd?: string } | undefined)?.cwd ||
      undefined

    const assistant = resolveAssistantForThread(threadId)
    const projectInstructions = renderInstructions(assistant?.instructions)
    const projectName = thread?.metadata?.project?.name

    const reasoningEffort: 'low' | 'medium' | 'high' | undefined =
      syncReasoningEffort === 'low' ||
      syncReasoningEffort === 'medium' ||
      syncReasoningEffort === 'high'
        ? syncReasoningEffort
        : syncReasoningEffort === 'xhigh' || syncReasoningEffort === 'max'
          ? 'high'
          : undefined

    updateThread(threadId, (prev) => ({
      ...prev,
      starting: false,
      status:
        partitioned.images.length > 0 && env?.target === 'remote_vm'
          ? 'Inspecting attached image…'
          : 'Thinking…',
    }))

    const result = await runAtomicAgentTurn(
      {
        threadId,
        sessionId: draft.sessionId,
        message: fullText,
        workingDir,
        projectInstructions,
        projectName,
        reasoningEffort,
        ...(partitioned.images.length > 0
          ? {
              attachments: partitioned.images,
              visionProvider: {
                providerId: syncPayload.providerId,
                baseUrl: syncPayload.baseUrl,
                apiKey: syncPayload.apiKey,
                model: syncPayload.model,
                ...(syncPayload.customHeaders
                  ? { customHeaders: syncPayload.customHeaders }
                  : {}),
              },
            }
          : {}),
      },
      (envelope) => {
        draft = applyAtomicAgentTurnEvent(draft, envelope)
        if (draft.sessionId) {
          const sid = draft.sessionId
          useAtomicAgentStore.setState((state) =>
            state.sessionToThread[sid] === threadId
              ? state
              : {
                  sessionToThread: {
                    ...state.sessionToThread,
                    [sid]: threadId,
                  },
                }
          )
          persistAtomicSessionId(threadId, sid)
        }

        const snapshot = draft
        updateThread(threadId, (prev) => {
          const nextMessages = prev.messages.map((m) =>
            m.id === assistantId ? snapshot.assistantMessage : m
          )
          return {
            ...prev,
            messages: nextMessages,
            plan: snapshot.plan,
            status: snapshot.status,
            error: snapshot.error ?? prev.error,
            sessionId: snapshot.sessionId ?? prev.sessionId,
            context: {
              tokens: prev.context.tokens,
              contextWindow: prev.context.contextWindow,
            },
            fileRevision: snapshot.didTouchFiles
              ? prev.fileRevision + 1
              : prev.fileRevision,
          }
        })
        if (draft.didTouchFiles) {
          draft = { ...draft, didTouchFiles: false }
        }
      }
    )

    const resolvedSessionId = result.sessionId ?? draft.sessionId
    if (resolvedSessionId) {
      persistAtomicSessionId(threadId, resolvedSessionId)
      useAtomicAgentStore.setState((state) => ({
        sessionToThread: {
          ...state.sessionToThread,
          [resolvedSessionId]: threadId,
        },
      }))
      // Fetch authoritative current window occupancy (`session.contextUsage.tokens`)
      // rather than the cumulative multi-step spend sum from SSE `usage`, and
      // backfill any non-streamed reasoning recorded in `session.turns`.
      try {
        const refreshed = await getAtomicAgentSession(resolvedSessionId)
        const {
          messages: refreshedMessages,
          contextTokens,
          contextWindow: serverWindow,
        } = sessionPayloadToUiMessages(refreshed)
        const latestServerUser = [...refreshedMessages]
          .reverse()
          .find((m) => m.role === 'user')
        const serverTurnText = (
          latestServerUser?.metadata as { atomicTurnText?: string } | undefined
        )?.atomicTurnText
        const backfilledAssistant = backfillAssistantReasoningFromSession(
          draft.assistantMessage,
          refreshedMessages
        )
        const assistantChanged = backfilledAssistant !== draft.assistantMessage
        if (assistantChanged) {
          draft = { ...draft, assistantMessage: backfilledAssistant }
        }
        const postLiveWindow = await resolveLiveAgentContextWindow(
          provider,
          selectedModel
        )
        updateThread(threadId, (prev) => ({
          ...prev,
          messages:
            serverTurnText || assistantChanged
              ? prev.messages.map((m) => {
                  if (serverTurnText && m.id === userMsg.id) {
                    return {
                      ...m,
                      metadata: {
                        ...(m.metadata && typeof m.metadata === 'object'
                          ? m.metadata
                          : {}),
                        atomicTurnText: serverTurnText,
                      },
                    }
                  }
                  if (assistantChanged && m.id === assistantId) {
                    return backfilledAssistant
                  }
                  return m
                })
              : prev.messages,
          context: {
            tokens: contextTokens ?? draft.tokens ?? prev.context.tokens,
            contextWindow:
              postLiveWindow ??
              serverWindow ??
              (contextWindow || prev.context.contextWindow),
          },
        }))
      } catch {
        if (draft.tokens !== undefined) {
          updateThread(threadId, (prev) => ({
            ...prev,
            context: {
              tokens: draft.tokens ?? prev.context.tokens,
              contextWindow: prev.context.contextWindow,
            },
          }))
        }
      }
    }

    if (draft.assistantMessage.parts.length > 0) {
      void persistUiMessageToThread(threadId, draft.assistantMessage)
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (msg !== 'Cancelled') {
      updateThread(threadId, (prev) => ({
        ...prev,
        error: msg,
      }))
    }
  } finally {
    updateThread(threadId, (prev) => ({
      ...prev,
      streaming: false,
      starting: false,
      status: undefined,
      approvals: [],
    }))
  }
}

export async function stopAtomicAgentTurn(threadId: string): Promise<void> {
  try {
    await cancelAtomicAgentTurn(threadId)
  } finally {
    updateThread(threadId, (prev) => ({
      ...prev,
      streaming: false,
      starting: false,
      status: undefined,
      approvals: [],
    }))
  }
}

export async function compactAtomicAgentThread(
  threadId: string,
  instructions?: string
): Promise<void> {
  const sessionId =
    useAtomicAgentStore.getState().threads[threadId]?.sessionId ??
    getStoredAtomicSessionId(threadId)
  if (!sessionId) {
    toast.info('Send a message first before compacting this session.')
    return
  }
  updateThread(threadId, (prev) => ({
    ...prev,
    compacting: true,
    status: 'Compacting conversation context…',
  }))
  try {
    await compactAtomicAgent(sessionId, instructions)
    try {
      const refreshed = await getAtomicAgentSession(sessionId)
      const { contextTokens } = sessionPayloadToUiMessages(refreshed)
      if (contextTokens !== null) {
        updateThread(threadId, (prev) => ({
          ...prev,
          context: {
            tokens: contextTokens,
            contextWindow: prev.context.contextWindow,
          },
        }))
      }
    } catch {
      // Non-fatal
    }
    toast.success('Compacted agent context')
  } catch (err) {
    toast.error(
      `Compaction failed: ${err instanceof Error ? err.message : String(err)}`
    )
  } finally {
    updateThread(threadId, (prev) => ({
      ...prev,
      compacting: false,
      status: undefined,
    }))
  }
}

export async function decideAtomicAgentApproval(
  threadId: string,
  approvalId: string,
  decision: 'allow-once' | 'allow-in-chat' | 'allow-always' | 'deny',
  reason?: string
): Promise<void> {
  await resolveAtomicAgentApproval({ approvalId, decision, reason })
  updateThread(threadId, (prev) => ({
    ...prev,
    approvals: prev.approvals.filter((a) => a.approvalId !== approvalId),
  }))
}

export async function respondAtomicAgentQuestion(
  threadId: string,
  approvalId: string,
  payload: { selected?: Array<string | number>; other?: string; skip?: boolean }
): Promise<void> {
  await answerAtomicAgentQuestion({ approvalId, ...payload })
  updateThread(threadId, (prev) => ({
    ...prev,
    approvals: prev.approvals.filter((a) => a.approvalId !== approvalId),
  }))
}

export async function sendAtomicAgentShellSecret(
  threadId: string,
  approvalId: string,
  secret: string
): Promise<void> {
  await submitAtomicAgentShellSecret({ approvalId, secret })
  updateThread(threadId, (prev) => ({
    ...prev,
    approvals: prev.approvals.filter((a) => a.approvalId !== approvalId),
  }))
}

export function clearAtomicAgentError(threadId: string) {
  updateThread(threadId, (prev) => ({ ...prev, error: undefined }))
}

export function recordAtomicAgentError(threadId: string, err: unknown) {
  const msg = err instanceof Error ? err.message : String(err)
  updateThread(threadId, (prev) => ({ ...prev, error: msg }))
}

export type AtomicAgentRewindScope = 'all' | 'conversation' | 'files'

export type AtomicAgentRewindPlan =
  | {
      mode: 'server'
      sessionId: string
      preview: AtomicAgentRewindPreview
    }
  | {
      mode: 'local'
      removedQuestions: number
      removedReplies: number
      reason?: string
    }

function findUserMessageIndexByOrdinal(
  messages: UIMessage[],
  priorQuestions: number
): number {
  let seen = 0
  for (let i = 0; i < messages.length; i++) {
    if (messages[i]?.role === 'user') {
      if (seen === priorQuestions) return i
      seen += 1
    }
  }
  return -1
}

export async function previewAtomicAgentRewindAt(
  threadId: string,
  priorQuestions: number,
  expectText: string
): Promise<AtomicAgentRewindPlan> {
  const view = useAtomicAgentStore.getState().threads[threadId]
  const messages = view?.messages ?? []
  const cutIndex = findUserMessageIndexByOrdinal(messages, priorQuestions)
  const tail = cutIndex >= 0 ? messages.slice(cutIndex) : []
  const removedQuestions = tail.filter((m) => m.role === 'user').length
  const removedReplies = tail.filter((m) => m.role !== 'user').length

  const sessionId =
    view?.sessionId ?? getStoredAtomicSessionId(threadId)
  if (!sessionId) {
    return {
      mode: 'local',
      removedQuestions,
      removedReplies,
    }
  }

  try {
    const preview = await previewAtomicAgentRewind({
      sessionId,
      priorQuestions,
      expectText,
    })
    return { mode: 'server', sessionId, preview }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (
      msg.includes('session_not_found') ||
      msg.includes('HTTP 404') ||
      msg.includes('nothing_to_rewind')
    ) {
      return {
        mode: 'local',
        removedQuestions,
        removedReplies,
        reason: 'This turn was not stored on the agent server; rewinding locally.',
      }
    }
    throw err
  }
}

async function deletePersistedMessages(
  threadId: string,
  messagesToDelete: UIMessage[]
) {
  if (messagesToDelete.length === 0) return
  const msgService = getServiceHub().messages()
  for (const msg of messagesToDelete) {
    try {
      await msgService.deleteMessage(threadId, msg.id)
    } catch {
      // Ignore individual delete failures (e.g. unsaved local draft message).
    }
  }
}

export async function rewindAtomicAgentAt(
  threadId: string,
  priorQuestions: number,
  expectText: string,
  scope: AtomicAgentRewindScope,
  planMode: 'server' | 'local' = 'server'
): Promise<void> {
  const view = useAtomicAgentStore.getState().threads[threadId]
  if (view?.streaming) {
    toast.error('Wait for the current turn to finish or stop it before rewinding.')
    return
  }

  const messages = view?.messages ?? []
  const cutIndex = findUserMessageIndexByOrdinal(messages, priorQuestions)
  const keptLocal = cutIndex >= 0 ? messages.slice(0, cutIndex) : messages
  const removedLocal = cutIndex >= 0 ? messages.slice(cutIndex) : []

  const sessionId =
    view?.sessionId ?? getStoredAtomicSessionId(threadId)

  const restoreFiles = scope === 'all' || scope === 'files'
  const rewindConversation = scope === 'all' || scope === 'conversation'

  let restoredText = expectText
  let restoredCount = 0
  let deletedCount = 0

  if (planMode === 'server' && sessionId) {
    const result = await rewindAtomicAgentSession({
      sessionId,
      priorQuestions,
      expectText,
      files: restoreFiles,
      conversation: rewindConversation,
    })
    restoredText = result.text || expectText
    restoredCount = result.restored?.length ?? 0
    deletedCount = result.deleted?.length ?? 0

    if (rewindConversation) {
      let nextMessages = keptLocal
      let nextPlan = keptLocal.length === 0 ? [] : (view?.plan ?? [])
      let nextContextTokens: number | null | undefined
      try {
        const refreshed = await getAtomicAgentSession(sessionId)
        const hydrated = sessionPayloadToUiMessages(refreshed)
        nextMessages = mergePersistedUserImages(hydrated.messages, keptLocal)
        nextPlan = hydrated.plan
        nextContextTokens = hydrated.contextTokens
      } catch {
        // Fall back to locally sliced messages if session fetch fails.
      }
      await deletePersistedMessages(threadId, removedLocal)
      updateThread(threadId, (prev) => ({
        ...prev,
        messages: nextMessages,
        plan: nextPlan,
        error: undefined,
        approvals: [],
        context: {
          tokens:
            nextContextTokens !== undefined
              ? nextContextTokens
              : nextMessages.length === 0
                ? null
                : prev.context.tokens,
          contextWindow: prev.context.contextWindow,
        },
        fileRevision:
          restoredCount + deletedCount > 0
            ? prev.fileRevision + 1
            : prev.fileRevision,
      }))
    } else {
      updateThread(threadId, (prev) => ({
        ...prev,
        error: undefined,
        fileRevision:
          restoredCount + deletedCount > 0
            ? prev.fileRevision + 1
            : prev.fileRevision,
      }))
    }
  } else {
    if (!rewindConversation) return
    await deletePersistedMessages(threadId, removedLocal)
    updateThread(threadId, (prev) => ({
      ...prev,
      messages: keptLocal,
      plan: keptLocal.length === 0 ? [] : prev.plan,
      error: undefined,
      approvals: [],
      context: {
        tokens: keptLocal.length === 0 ? null : prev.context.tokens,
        contextWindow: prev.context.contextWindow,
      },
    }))
  }

  const cleanRestoredText = stripAtomicAttachedImagesBlock(restoredText)
  if (rewindConversation && cleanRestoredText) {
    usePrompt.getState().setDraft(threadId, cleanRestoredText)
  }

  const touchedFiles = restoredCount + deletedCount
  if (scope === 'files') {
    toast.success(
      touchedFiles > 0
        ? `Reverted ${touchedFiles} ${touchedFiles === 1 ? 'file' : 'files'}`
        : 'Files already match that checkpoint'
    )
  } else if (restoreFiles && touchedFiles > 0) {
    toast.success(
      `Rewound chat and reverted ${touchedFiles} ${touchedFiles === 1 ? 'file' : 'files'}`
    )
  } else {
    toast.success('Rewound chat — message restored to input box')
  }
}

