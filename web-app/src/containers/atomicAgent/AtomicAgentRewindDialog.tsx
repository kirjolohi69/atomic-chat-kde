import { useEffect, useState } from 'react'
import {
  AlertTriangle,
  FileCode,
  Loader2,
  RotateCcw,
  Trash2,
} from '@/components/icons/lucide'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { cn } from '@/lib/utils'
import {
  previewAtomicAgentRewindAt,
  rewindAtomicAgentAt,
  type AtomicAgentRewindPlan,
  type AtomicAgentRewindScope,
} from '@/stores/atomic-agent-store'
import { toast } from 'sonner'

export type RewindTarget = {
  priorQuestions: number
  text: string
  displayText?: string
}

export function AtomicAgentRewindDialog({
  threadId,
  target,
  onClose,
}: {
  threadId: string
  target: RewindTarget | null
  onClose: () => void
}) {
  const open = Boolean(target)
  const [loading, setLoading] = useState(false)
  const [applying, setApplying] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [plan, setPlan] = useState<AtomicAgentRewindPlan | null>(null)
  const [scope, setScope] = useState<AtomicAgentRewindScope>('all')

  useEffect(() => {
    if (!target) {
      setPlan(null)
      setError(null)
      setScope('all')
      return
    }
    let active = true
    setLoading(true)
    setError(null)
    setPlan(null)
    previewAtomicAgentRewindAt(threadId, target.priorQuestions, target.text)
      .then((nextPlan) => {
        if (!active) return
        setPlan(nextPlan)
        if (nextPlan.mode === 'local') {
          setScope('conversation')
        } else {
          setScope('all')
        }
      })
      .catch((err) => {
        if (!active) return
        setError(err instanceof Error ? err.message : String(err))
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [threadId, target])

  const serverPreview = plan?.mode === 'server' ? plan.preview : null
  const files = serverPreview?.files ?? []
  const uncovered = serverPreview?.uncovered ?? []
  const notRestorable = serverPreview?.notRestorable ?? []
  const hasFiles = files.length > 0

  const handleConfirm = async () => {
    if (!target || !plan) return
    setApplying(true)
    try {
      const effectiveScope: AtomicAgentRewindScope =
        plan.mode === 'local' ? 'conversation' : scope
      await rewindAtomicAgentAt(
        threadId,
        target.priorQuestions,
        target.text,
        effectiveScope,
        plan.mode
      )
      onClose()
    } catch (err) {
      toast.error(
        `Rewind failed: ${err instanceof Error ? err.message : String(err)}`
      )
    } finally {
      setApplying(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !next && !applying && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <RotateCcw className="size-4 text-primary" aria-hidden />
            <span>Rewind Agent Conversation</span>
          </DialogTitle>
          <DialogDescription>
            Go back to right before this message and restore its text to the
            input box so you can edit and resend.
          </DialogDescription>
        </DialogHeader>

        {target && (
          <div className="space-y-3 py-1">
            <div className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-foreground">
              <div className="mb-0.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                Rewind target
              </div>
              <p className="line-clamp-3 whitespace-pre-wrap break-words">
                {target.displayText || target.text}
              </p>
            </div>

            {loading ? (
              <div className="flex items-center justify-center py-6 text-xs text-muted-foreground">
                <Loader2 className="mr-2 size-4 animate-spin" aria-hidden />
                Checking file checkpoints…
              </div>
            ) : error ? (
              <div
                role="alert"
                className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
              >
                {error}
              </div>
            ) : plan ? (
              <>
                {plan.mode === 'server' && hasFiles && (
                  <div className="space-y-1.5">
                    <div className="text-xs font-medium text-foreground">
                      File changes to revert ({files.length})
                    </div>
                    <div className="max-h-36 space-y-1 overflow-y-auto rounded-lg border border-border bg-muted/25 p-2 font-mono text-[11px]">
                      {files.map((item) => (
                        <div
                          key={`${item.action}:${item.path}`}
                          className="flex items-center gap-2"
                        >
                          {item.action === 'delete' ? (
                            <Trash2
                              className="size-3.5 shrink-0 text-destructive"
                              aria-hidden
                            />
                          ) : (
                            <FileCode
                              className="size-3.5 shrink-0 text-primary"
                              aria-hidden
                            />
                          )}
                          <span className="min-w-0 flex-1 truncate">
                            {item.path}
                          </span>
                          <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] uppercase text-muted-foreground">
                            {item.action}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {plan.mode === 'server' &&
                  (uncovered.length > 0 ||
                    notRestorable.length > 0 ||
                    serverPreview?.incomplete) && (
                    <div className="flex items-start gap-2 rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
                      <AlertTriangle
                        className="mt-0.5 size-3.5 shrink-0"
                        aria-hidden
                      />
                      <div className="space-y-0.5">
                        {uncovered.length > 0 && (
                          <p>
                            Shell / git commands ran after this message (
                            {uncovered
                              .map((u) => `${u.tool} ×${u.count}`)
                              .join(', ')}
                            ). Their side effects are not automatically
                            reverted.
                          </p>
                        )}
                        {notRestorable.length > 0 && (
                          <p>
                            {notRestorable.length} file{' '}
                            {notRestorable.length === 1 ? 'change' : 'changes'}{' '}
                            had no saved checkpoint and will stay as-is.
                          </p>
                        )}
                        {serverPreview?.incomplete && (
                          <p>
                            Older file checkpoints from this turn were pruned;
                            some file changes may remain.
                          </p>
                        )}
                      </div>
                    </div>
                  )}

                {plan.mode === 'local' && plan.reason && (
                  <p className="text-xs text-muted-foreground">{plan.reason}</p>
                )}

                {plan.mode === 'server' && hasFiles ? (
                  <div className="space-y-1.5">
                    <div className="text-xs font-medium text-foreground">
                      What should be rewound?
                    </div>
                    <div className="grid gap-1.5">
                      {(
                        [
                          {
                            id: 'all',
                            title: 'Chat & files',
                            desc: `Remove subsequent messages and revert ${files.length} ${files.length === 1 ? 'file' : 'files'}.`,
                          },
                          {
                            id: 'conversation',
                            title: 'Chat only',
                            desc: 'Remove subsequent messages and keep all current files untouched.',
                          },
                          {
                            id: 'files',
                            title: 'Files only',
                            desc: `Revert ${files.length} ${files.length === 1 ? 'file' : 'files'} while keeping the chat history.`,
                          },
                        ] as const
                      ).map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => setScope(opt.id)}
                          className={cn(
                            'cursor-pointer rounded-lg border px-3 py-2 text-left transition-colors',
                            scope === opt.id
                              ? 'border-primary bg-primary/5'
                              : 'border-border hover:bg-muted/50'
                          )}
                        >
                          <div className="text-xs font-medium text-foreground">
                            {opt.title}
                          </div>
                          <div className="text-[11px] text-muted-foreground">
                            {opt.desc}
                          </div>
                        </button>
                      ))}
                    </div>
                  </div>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    {plan.mode === 'server'
                      ? `Removes ${serverPreview?.removed.questions ?? 1} user ${
                          (serverPreview?.removed.questions ?? 1) === 1
                            ? 'message'
                            : 'messages'
                        } and ${serverPreview?.removed.replies ?? 0} assistant ${
                          (serverPreview?.removed.replies ?? 0) === 1
                            ? 'reply'
                            : 'replies'
                        }. No tracked file edits to revert.`
                      : `Removes ${plan.removedQuestions} user ${
                          plan.removedQuestions === 1 ? 'message' : 'messages'
                        } and ${plan.removedReplies} assistant ${
                          plan.removedReplies === 1 ? 'reply' : 'replies'
                        } from this chat.`}
                  </p>
                )}
              </>
            ) : null}
          </div>
        )}

        <DialogFooter>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={applying}
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={loading || applying || Boolean(error) || !plan}
            onClick={() => void handleConfirm()}
          >
            {applying && (
              <Loader2 className="mr-1.5 size-3.5 animate-spin" aria-hidden />
            )}
            Rewind
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
