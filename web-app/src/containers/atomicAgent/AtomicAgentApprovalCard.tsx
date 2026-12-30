import { useState } from 'react'
import { ShieldAlert, CircleHelp } from '@/components/icons/lucide'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import type { AtomicAgentApprovalRequest } from '@/lib/atomic-agent/events'
import {
  decideAtomicAgentApproval,
  respondAtomicAgentQuestion,
  sendAtomicAgentShellSecret,
} from '@/stores/atomic-agent-store'
import { toast } from 'sonner'

export function AtomicAgentApprovalCard({
  threadId,
  request,
}: {
  threadId: string
  request: AtomicAgentApprovalRequest
}) {
  const [busy, setBusy] = useState(false)
  const [denyReason, setDenyReason] = useState('')
  const [selectedOptions, setSelectedOptions] = useState<string[]>([])
  const [otherText, setOtherText] = useState('')
  const [secretValue, setSecretValue] = useState('')

  const handleDecision = async (
    decision: 'allow-once' | 'allow-in-chat' | 'allow-always' | 'deny'
  ) => {
    setBusy(true)
    try {
      await decideAtomicAgentApproval(
        threadId,
        request.approvalId,
        decision,
        decision === 'deny' ? denyReason.trim() || undefined : undefined
      )
    } catch (err) {
      toast.error(
        `Approval failed: ${err instanceof Error ? err.message : String(err)}`
      )
    } finally {
      setBusy(false)
    }
  }

  // Interactive `ask_user` question card
  if (request.category === 'user_question' && request.question) {
    const q = request.question
    const options = q.options ?? []
    const toggleOption = (label: string) => {
      if (q.multiSelect) {
        setSelectedOptions((prev) =>
          prev.includes(label)
            ? prev.filter((item) => item !== label)
            : [...prev, label]
        )
      } else {
        setSelectedOptions([label])
      }
    }

    const submitAnswer = async (skip = false) => {
      setBusy(true)
      try {
        await respondAtomicAgentQuestion(
          threadId,
          request.approvalId,
          skip
            ? { skip: true }
            : {
                ...(selectedOptions.length > 0
                  ? { selected: selectedOptions }
                  : {}),
                ...(otherText.trim() ? { other: otherText.trim() } : {}),
              }
        )
      } catch (err) {
        toast.error(
          `Failed to submit answer: ${err instanceof Error ? err.message : String(err)}`
        )
      } finally {
        setBusy(false)
      }
    }

    return (
      <div
        data-testid="atomic-agent-question-card"
        className="mb-3 space-y-3 rounded-xl border border-primary/30 bg-card p-3.5 text-sm shadow-sm"
      >
        <div className="flex items-start gap-2">
          <CircleHelp className="mt-0.5 size-4 shrink-0 text-primary" />
          <div className="min-w-0 flex-1 space-y-0.5">
            {q.header && (
              <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                {q.header}
              </div>
            )}
            <div className="font-medium text-foreground">{q.question}</div>
          </div>
        </div>

        {options.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {options.map((opt) => {
              const active = selectedOptions.includes(opt.label)
              return (
                <Button
                  key={opt.label}
                  type="button"
                  size="sm"
                  variant={active ? 'default' : 'outline'}
                  disabled={busy}
                  onClick={() => toggleOption(opt.label)}
                  title={opt.description}
                  className="h-auto py-1.5 text-xs"
                >
                  {opt.label}
                </Button>
              )
            })}
          </div>
        )}

        {(q.allowOther !== false || options.length === 0) && (
          <Input
            value={otherText}
            onChange={(e) => setOtherText(e.target.value)}
            placeholder="Type an answer or extra details…"
            disabled={busy}
            className="h-8 text-xs"
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (selectedOptions.length > 0 || otherText.trim())) {
                e.preventDefault()
                void submitAnswer(false)
              }
            }}
          />
        )}

        <div className="flex items-center justify-end gap-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => void submitAnswer(true)}
          >
            Skip
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={
              busy || (selectedOptions.length === 0 && !otherText.trim())
            }
            onClick={() => void submitAnswer(false)}
          >
            Submit
          </Button>
        </div>
      </div>
    )
  }

  // Interactive masked shell secret input
  if (request.category === 'shell_secret_input') {
    const submitSecret = async () => {
      if (!secretValue) return
      setBusy(true)
      try {
        await sendAtomicAgentShellSecret(
          threadId,
          request.approvalId,
          secretValue
        )
        setSecretValue('')
      } catch (err) {
        toast.error(
          `Failed to submit secret: ${err instanceof Error ? err.message : String(err)}`
        )
      } finally {
        setBusy(false)
      }
    }

    return (
      <div
        data-testid="atomic-agent-secret-card"
        className="mb-3 space-y-2.5 rounded-xl border border-amber-500/40 bg-card p-3.5 text-sm shadow-sm"
      >
        <div className="flex items-start gap-2">
          <ShieldAlert className="mt-0.5 size-4 shrink-0 text-amber-500" />
          <div className="min-w-0 flex-1">
            <div className="font-medium text-foreground">
              {request.secretPrompt?.prompt || 'Interactive command requests a secret'}
            </div>
            {request.secretPrompt?.command && (
              <div className="mt-0.5 truncate font-mono text-xs text-muted-foreground">
                {request.secretPrompt.command}
              </div>
            )}
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Input
            type="password"
            value={secretValue}
            onChange={(e) => setSecretValue(e.target.value)}
            placeholder="Enter secret (never logged or saved)…"
            disabled={busy}
            className="h-8 flex-1 text-xs"
            onKeyDown={(e) => {
              if (e.key === 'Enter' && secretValue) {
                e.preventDefault()
                void submitSecret()
              }
            }}
          />
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => void handleDecision('deny')}
          >
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={busy || !secretValue}
            onClick={() => void submitSecret()}
          >
            Send
          </Button>
        </div>
      </div>
    )
  }

  // Standard tool approval prompt
  return (
    <div
      data-testid="atomic-agent-approval-card"
      className="mb-3 space-y-2.5 rounded-xl border border-amber-500/35 bg-card p-3.5 text-sm shadow-sm"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-start gap-2">
          <ShieldAlert className="mt-0.5 size-4 shrink-0 text-amber-500" />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5 font-medium text-foreground">
              <span>Approval needed: {request.tool}</span>
              {request.riskLevel && (
                <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-600 dark:text-amber-400">
                  Risk: {request.riskLevel}
                </span>
              )}
            </div>
            {request.reason && (
              <p className="mt-0.5 text-xs text-muted-foreground">
                {request.reason}
              </p>
            )}
            {request.riskNote && (
              <p className="mt-0.5 text-xs text-amber-600 dark:text-amber-400">
                {request.riskNote}
              </p>
            )}
            {request.egress?.label && (
              <p className="mt-0.5 text-xs text-muted-foreground">
                {request.egress.label}
              </p>
            )}
          </div>
        </div>
      </div>

      {request.preview && (
        <pre className="max-h-36 overflow-auto rounded-lg bg-muted/60 p-2.5 font-mono text-xs whitespace-pre-wrap break-all text-foreground">
          {request.preview}
        </pre>
      )}

      <Input
        value={denyReason}
        onChange={(e) => setDenyReason(e.target.value)}
        placeholder="Optional note if denying (sent to the agent)…"
        disabled={busy}
        className="h-8 text-xs"
      />

      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={() => void handleDecision('deny')}
        >
          Deny
        </Button>
        {request.canShape && (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={busy}
            onClick={() => void handleDecision('allow-in-chat')}
          >
            Allow in chat
          </Button>
        )}
        {request.canAlways && (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={busy}
            onClick={() => void handleDecision('allow-always')}
            title={request.alwaysLabel}
          >
            Always allow
          </Button>
        )}
        <Button
          type="button"
          size="sm"
          disabled={busy}
          onClick={() => void handleDecision('allow-once')}
        >
          Allow once
        </Button>
      </div>
    </div>
  )
}
