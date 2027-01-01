import { Loader2, RotateCcw } from '@/components/icons/lucide'
import { Fragment, useEffect, useMemo, useState } from 'react'
import { createFileRoute, Navigate, redirect } from '@tanstack/react-router'
import { currentDesktopPlatform } from '@/constants/integrations'
import {
  Conversation,
  ConversationAutoScroll,
  ConversationContent,
  ConversationScrollButton,
} from '@/components/ai-elements/conversation'
import { AgentContextSizeControl } from '@/containers/ContextSizeControl'
import ChatInput from '@/containers/ChatInput'
import { MessageItem } from '@/containers/MessageItem'
import { WorkspaceRecovery } from '@/containers/WorkspaceRecovery'
import { AgentWorkspaceLayout } from '@/containers/AgentWorkspaceLayout'
import { ConversationTabs } from '@/containers/ConversationTabs'
import ConversationHeader from '@/components/ConversationHeader'
import { AtomicAgentPlanCard } from '@/containers/atomicAgent/AtomicAgentPlanCard'
import { AtomicAgentApprovalCard } from '@/containers/atomicAgent/AtomicAgentApprovalCard'
import { AtomicAgentEnvironmentBadge } from '@/containers/atomicAgent/AtomicAgentEnvironmentDialog'
import {
  AtomicAgentRewindDialog,
  type RewindTarget,
} from '@/containers/atomicAgent/AtomicAgentRewindDialog'
import { ToolActivityGroup } from '@/components/ai-elements/tools/activity-group'
import { collectChatResources } from '@/lib/chat-results'
import { useReasoningAutoScroll } from '@/hooks/useReasoningAutoScroll'
import { useTools } from '@/hooks/useTools'
import { useThreads } from '@/hooks/useThreads'
import { getServiceHub } from '@/hooks/useServiceHub'
import { resolveAgentWorkspaceRoot } from '@/services/agent/tauri'
import { useComposerSecureEnvironment } from '@/hooks/useSecureEnvironments'
import { useAgentMode } from '@/hooks/useAgentMode'
import { useInitialMessage } from '@/hooks/useInitialMessage'
import { useModelProvider } from '@/hooks/useModelProvider'
import { useTranslation } from '@/i18n/react-i18next-compat'
import {
  clearAtomicAgentError,
  compactAtomicAgentThread,
  connectAtomicAgentThread,
  emptyAtomicAgentView,
  recordAtomicAgentError,
  refreshAtomicAgentContextWindow,
  sendAtomicAgentMessage,
  stopAtomicAgentTurn,
  syncAtomicAgentCodingMode,
  useAtomicAgentStore,
} from '@/stores/atomic-agent-store'

export const Route = createFileRoute('/agent/$threadId')({
  beforeLoad: () => {
    if (!currentDesktopPlatform()) throw redirect({ to: '/' })
  },
  component: AgentThreadRoute,
})

function AgentThreadRoute() {
  const { threadId } = Route.useParams()
  const thread = useThreads((s) => s.threads[threadId])
  if (thread && thread.metadata?.kind !== 'agent')
    return <Navigate to="/threads/$threadId" params={{ threadId }} replace />
  return <AgentThread key={threadId} id={threadId} thread={thread} />
}

function AgentThread({ id, thread }: { id: string; thread?: Thread }) {
  useTools()
  const { t } = useTranslation()
  const view = useAtomicAgentStore((s) => s.threads[id] ?? emptyAtomicAgentView)
  const daemonStatus = useAtomicAgentStore((s) => s.status)
  const initial = useInitialMessage((state) => state.byThread[id])
  const planning = useAgentMode((s) => Boolean(s.planModes[id]))
  const approvalMode = useAgentMode((s) => s.approvalModes[id] ?? 'manual')
  const selectedProvider = useModelProvider((s) => s.selectedProvider)
  const selectedModelId = useModelProvider((s) => s.selectedModel?.id)
  const [connected, setConnected] = useState(false)
  const [rewindTarget, setRewindTarget] = useState<RewindTarget | null>(null)

  const messages = view.messages
  const reasoningScroll = useReasoningAutoScroll(view.streaming, messages)

  const activeTurn =
    initial || view.starting || view.streaming
      ? String(messages.filter((message) => message.role === 'user').length)
      : undefined

  const latest = messages.at(-1)
  const emptyReply =
    latest?.role === 'assistant' &&
    latest.parts.every(
      (part) =>
        (part.type === 'text' || part.type === 'reasoning') && !part.text.trim()
    )
  const waiting =
    !view.error &&
    Boolean(initial || view.starting || view.streaming) &&
    (latest?.role !== 'assistant' || emptyReply)

  const workspace = useAgentMode((s) => s.workspaces[id])
  const agentFiles = useMemo(
    () => ({ threadId: id, workspace, docked: true }),
    [id, workspace]
  )
  const resources = useMemo(
    () => collectChatResources(messages, workspace),
    [messages, workspace]
  )

  const environment = useComposerSecureEnvironment(
    true,
    thread?.metadata?.project?.id
  )
  const secureFolder =
    environment?.folders.find((folder) => folder.canEdit) ??
    environment?.folders[0]
  const agent = thread?.metadata?.agent
  const exists = Boolean(agent)
  const folderPath = environment ? secureFolder?.path : agent?.cwd || undefined
  const folderCanEdit = environment ? Boolean(secureFolder?.canEdit) : true
  const [folderRevision, setFolderRevision] = useState(0)
  const [folderResolutionFailed, setFolderUnavailable] = useState(false)
  const folderUnavailable = folderResolutionFailed && !workspace?.primaryRoot

  useEffect(() => {
    if (!exists) return
    let active = true
    void resolveAgentWorkspaceRoot(folderPath, id)
      .then((root) => {
        if (active) {
          setFolderUnavailable(false)
          useAgentMode.getState().setPrimaryRoot(id, {
            ...root,
            canEdit: folderCanEdit,
          })
        }
      })
      .catch((e) => {
        if (!active) return
        setFolderUnavailable(true)
        useAgentMode.getState().setPrimaryRoot(id)
        recordAtomicAgentError(id, e)
      })
    return () => {
      active = false
    }
  }, [exists, folderPath, folderCanEdit, folderRevision, id])

  useEffect(() => {
    if (!exists) return
    let active = true
    useThreads.getState().setCurrentThreadId(id)
    void connectAtomicAgentThread(id)
      .then(() => {
        if (!active) return
        const pendingInitial = useInitialMessage.getState().consume(id)
        setConnected(true)
        if (pendingInitial) {
          void sendAtomicAgentMessage(
            id,
            pendingInitial.text,
            pendingInitial.files
          )
        }
      })
      .catch((e) => {
        if (active) {
          recordAtomicAgentError(id, e)
          setConnected(true)
        }
      })
    return () => {
      active = false
    }
  }, [id, exists])

  // Keep Atomic Agent's live coding mode aligned with the composer's Plan and Approval toggles.
  useEffect(() => {
    if (!connected) return
    void syncAtomicAgentCodingMode(id)
  }, [connected, id, planning, approvalMode])

  // Refresh the displayed context window when switching models/providers or restarting Ollama.
  useEffect(() => {
    if (!exists || !selectedProvider || !selectedModelId) return
    void refreshAtomicAgentContextWindow(id)
  }, [exists, id, selectedProvider, selectedModelId])

  if (!thread)
    return (
      <div role="status" className="flex flex-1 items-center justify-center">
        <Loader2
          aria-hidden
          className="size-4 animate-spin text-muted-foreground"
        />
        <span className="sr-only">{t('chat:pi.loading')}</span>
      </div>
    )

  const pendingApproval = view.approvals[0]
  const planLocked = !connected || Boolean(initial) || view.starting

  async function addFolder() {
    const path = await getServiceHub()
      .dialog()
      .open({ directory: true, multiple: false })
    if (typeof path === 'string') {
      useAgentMode.getState().addExternalRoot(id, {
        ...(await resolveAgentWorkspaceRoot(path)),
        canEdit: false,
      })
    }
  }

  return (
    <div className="chat-thread flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <ConversationHeader mode="agent" threadId={id}>
        <div className="flex min-w-0 items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <ConversationTabs mode="agent" threadId={id} title={thread?.title} />
          </div>
          <AtomicAgentEnvironmentBadge />
        </div>
      </ConversationHeader>
      <AgentWorkspaceLayout
        resources={resources}
        threadView
        threadId={id}
        piAgent
        filesEnabled={daemonStatus?.target !== 'remote_vm'}
        workspace={workspace ?? { externalRoots: [] }}
        recovery={
          (workspace?.primaryRoot || folderUnavailable) && (
            <>
              {folderUnavailable && (
                <p
                  role="status"
                  className="text-xs text-muted-foreground wrap-anywhere"
                >
                  {t('chat:agentWorkspace.unavailable')} {folderPath}
                </p>
              )}
              <WorkspaceRecovery
                threadId={id}
                disabled={planLocked}
                retry={
                  environment || thread.metadata?.scheduledTaskId
                    ? () => setFolderRevision((value) => value + 1)
                    : undefined
                }
              />
            </>
          )
        }
        onAddExternal={() =>
          void addFolder().catch((e) => recordAtomicAgentError(id, e))
        }
        refreshKey={view.fileRevision}
        isGenerating={view.streaming}
      >
        <div className="relative min-h-0 flex-1">
          <Conversation className="absolute inset-0 text-start">
            <ConversationContent className="thread-messages mx-auto py-6">
              {daemonStatus && !daemonStatus.available && (
                <div
                  role="alert"
                  className="mb-4 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3.5 py-2.5 text-sm text-foreground"
                >
                  {daemonStatus.target === 'remote_vm' ? (
                    <>
                      <div className="font-medium">
                        Remote Proxmox VM not configured
                      </div>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        Run{' '}
                        <code className="rounded bg-muted px-1 py-0.5">
                          ./scripts/setup-proxmox-agent-vm.sh
                        </code>{' '}
                        on your Proxmox VM, then click the environment badge in
                        the top-right to enter its URL and API key.
                      </p>
                    </>
                  ) : daemonStatus.bwrapAvailable === false ? (
                    <>
                      <div className="font-medium">
                        Bubblewrap (bwrap) required for Local Sandbox
                      </div>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        Install{' '}
                        <code className="rounded bg-muted px-1 py-0.5">
                          bubblewrap
                        </code>{' '}
                        via{' '}
                        <code className="rounded bg-muted px-1 py-0.5">
                          sudo pacman -S bubblewrap
                        </code>{' '}
                        (or re-run{' '}
                        <code className="rounded bg-muted px-1 py-0.5">
                          ./scripts/install-kde-portable.sh --install-deps ~/Apps/atomic-chat-kde
                        </code>
                        ) so local Agent runs stay strictly isolated.
                      </p>
                    </>
                  ) : (
                    <>
                      <div className="font-medium">
                        Atomic Agent binary not found
                      </div>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        Re-run{' '}
                        <code className="rounded bg-muted px-1 py-0.5">
                          ./scripts/install-kde-portable.sh ~/Apps/atomic-chat-kde
                        </code>{' '}
                        to bundle Atomic Agent inside your portable folder, or
                        install{' '}
                        <code className="rounded bg-muted px-1 py-0.5">
                          atomic-agent
                        </code>{' '}
                        on PATH.
                      </p>
                    </>
                  )}
                </div>
              )}

              {(() => {
                let userOrdinal = 0
                return messages.map((message, i) => {
                  if (waiting && emptyReply && message === latest) return null
                  const isUser = message.role === 'user'
                  const priorQuestions = isUser ? userOrdinal++ : -1
                  const userText = isUser
                    ? message.parts
                        .filter(
                          (p): p is { type: 'text'; text: string } =>
                            p.type === 'text' && typeof p.text === 'string'
                        )
                        .map((p) => p.text)
                        .join('\n')
                        .trim()
                    : ''
                  const rawTurnText =
                    isUser &&
                    typeof (message.metadata as { atomicTurnText?: unknown } | undefined)
                      ?.atomicTurnText === 'string'
                      ? (message.metadata as { atomicTurnText: string }).atomicTurnText
                      : userText
                  const canRewind =
                    isUser &&
                    Boolean(rawTurnText) &&
                    !view.streaming &&
                    !view.starting &&
                    !view.compacting

                  return (
                    <Fragment key={message.id}>
                      <div className="group/agent-msg">
                        <MessageItem
                          agentFiles={
                            daemonStatus?.target === 'remote_vm'
                              ? undefined
                              : agentFiles
                          }
                          message={message}
                          status={view.streaming ? 'streaming' : 'ready'}
                          isFirstMessage={i === 0}
                          isLastMessage={i === messages.length - 1}
                          reasoningContainerRef={reasoningScroll.containerRef}
                          onReasoningScroll={reasoningScroll.onScroll}
                          hideActions
                        />
                        {canRewind && (
                          <div className="-mt-1 mb-2 flex justify-end">
                            <button
                              type="button"
                              data-testid={`atomic-agent-rewind-${priorQuestions}`}
                              onClick={() =>
                                setRewindTarget({
                                  priorQuestions,
                                  text: rawTurnText,
                                  displayText: userText,
                                })
                              }
                              className="inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-0.5 text-xs text-muted-foreground opacity-65 transition-opacity hover:bg-muted hover:text-foreground hover:opacity-100 group-hover/agent-msg:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                              title="Rewind chat and files to before this message"
                            >
                              <RotateCcw className="size-3" aria-hidden />
                              <span>Rewind</span>
                            </button>
                          </div>
                        )}
                      </div>
                    </Fragment>
                  )
                })
              })()}

              {view.error && (
                <div
                  role="alert"
                  className="mb-3 flex items-start justify-between gap-3 rounded-xl border border-destructive/20 bg-destructive/5 px-3 py-2 text-sm text-destructive wrap-anywhere"
                >
                  <span>{view.error}</span>
                  <button
                    type="button"
                    className="shrink-0 text-xs underline"
                    onClick={() => clearAtomicAgentError(id)}
                  >
                    Dismiss
                  </button>
                </div>
              )}

              {waiting && !view.status && !pendingApproval && (
                <div role="status" className="empty:hidden">
                  <ToolActivityGroup active working tools={[]} />
                </div>
              )}

              {view.status && (
                <div
                  role="status"
                  className="flex items-center gap-2 text-sm text-muted-foreground"
                >
                  <Loader2 className="size-3.5 animate-spin" aria-hidden />
                  <span>{view.status}</span>
                </div>
              )}
            </ConversationContent>
            <ConversationAutoScroll trigger={activeTurn} />
            <ConversationScrollButton />
          </Conversation>
        </div>

        <div className="thread-composer mx-auto min-w-0 shrink-0 pt-3 pb-2">
          <AtomicAgentPlanCard items={view.plan} />

          {pendingApproval && (
            <AtomicAgentApprovalCard
              key={pendingApproval.approvalId}
              threadId={id}
              request={pendingApproval}
            />
          )}

          <ChatInput
            standardLayout
            agentContextControl={
              view.context.contextWindow > 0 && (
                <AgentContextSizeControl
                  tokens={view.context.tokens}
                  capacity={view.context.contextWindow}
                  busy={planLocked || view.streaming}
                  compacting={view.compacting}
                  onCompact={() => void compactAtomicAgentThread(id)}
                />
              )
            }
            mode="agent"
            planModeLocked={planLocked}
            threadId={id}
            projectId={thread.metadata?.project?.id}
            chatStatus={
              view.streaming
                ? 'streaming'
                : view.starting
                  ? 'submitted'
                  : 'ready'
            }
            onInputError={(message) => recordAtomicAgentError(id, message)}
            onFollowUp={(text, files) =>
              void sendAtomicAgentMessage(id, text, files)
            }
            onStop={() => void stopAtomicAgentTurn(id)}
            onSubmit={(text, files) =>
              void sendAtomicAgentMessage(id, text, files)
            }
          />
        </div>
      </AgentWorkspaceLayout>
      <AtomicAgentRewindDialog
        threadId={id}
        target={rewindTarget}
        onClose={() => setRewindTarget(null)}
      />
    </div>
  )
}
