import { useState } from 'react'
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  CircleIcon,
  Loader2,
} from '@/components/icons/lucide'
import type { AtomicAgentPlanItem } from '@/lib/atomic-agent/events'
import { cn } from '@/lib/utils'

export function AtomicAgentPlanCard({
  items,
}: {
  items: readonly AtomicAgentPlanItem[]
}) {
  const [collapsed, setCollapsed] = useState(false)

  if (items.length === 0) return null

  const completedCount = items.filter((i) => i.status === 'completed').length
  const activeStep = items.find((i) => i.status === 'in_progress')

  return (
    <div
      data-testid="atomic-agent-plan"
      className="mb-2.5 overflow-hidden rounded-xl border border-border/80 bg-card/90 text-sm shadow-xs"
    >
      <button
        type="button"
        onClick={() => setCollapsed((v) => !v)}
        className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left transition-colors hover:bg-muted/40"
      >
        <div className="flex min-w-0 items-center gap-2">
          {collapsed ? (
            <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
          ) : (
            <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
          )}
          <span className="font-medium text-foreground">Plan</span>
          {collapsed && activeStep && (
            <span className="truncate text-xs text-muted-foreground">
              · {activeStep.step}
            </span>
          )}
        </div>
        <span className="shrink-0 font-mono text-xs text-muted-foreground">
          {completedCount}/{items.length}
        </span>
      </button>
      {!collapsed && (
        <ul className="space-y-1 border-t border-border/60 px-3 py-2">
          {items.map((item, idx) => (
            <li
              key={`${idx}-${item.step}`}
              className={cn(
                'flex items-start gap-2 text-xs leading-relaxed',
                item.status === 'completed' && 'text-muted-foreground line-through',
                item.status === 'cancelled' && 'text-muted-foreground/70 line-through',
                item.status === 'in_progress' && 'font-medium text-foreground',
                item.status === 'pending' && 'text-muted-foreground'
              )}
            >
              {item.status === 'completed' ? (
                <CheckCircle2 className="mt-0.5 size-3.5 shrink-0 text-emerald-500" />
              ) : item.status === 'in_progress' ? (
                <Loader2 className="mt-0.5 size-3.5 shrink-0 animate-spin text-primary" />
              ) : item.status === 'cancelled' ? (
                <CircleAlert className="mt-0.5 size-3.5 shrink-0 text-muted-foreground/60" />
              ) : (
                <CircleIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground/50" />
              )}
              <span className="min-w-0 wrap-anywhere">{item.step}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
