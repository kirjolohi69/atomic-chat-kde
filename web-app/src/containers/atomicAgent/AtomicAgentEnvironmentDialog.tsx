import { useCallback, useEffect, useState } from 'react'
import {
  CheckCircle2,
  CircleAlert,
  Code2,
  FileText,
  Folder,
  FolderPlus,
  Github,
  Globe,
  Loader2,
  Search,
  Server,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  Zap,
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
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { getServiceHub } from '@/hooks/useServiceHub'
import { cn } from '@/lib/utils'
import {
  getAtomicAgentGuardRules,
  saveAtomicAgentGuardRules,
  testAtomicAgentRemoteVm,
  type AgentCapabilitiesConfig,
  type AgentEnvironmentPublicView,
  type AgentTargetKind,
  type FolderAccess,
  type GrantedFolder,
} from '@/services/atomic-agent/tauri'
import {
  refreshAtomicAgentEnvironment,
  refreshAtomicAgentStatus,
  saveAtomicAgentEnvironmentAndRefresh,
  useAtomicAgentStore,
} from '@/stores/atomic-agent-store'
import { toast } from 'sonner'

type DialogTab = 'environment' | 'folders' | 'tools' | 'guard'

export function AtomicAgentEnvironmentBadge({
  className,
}: {
  className?: string
}) {
  const [open, setOpen] = useState(false)
  const environment = useAtomicAgentStore((s) => s.environment)
  const status = useAtomicAgentStore((s) => s.status)

  useEffect(() => {
    if (!environment) {
      void refreshAtomicAgentEnvironment()
    }
    if (!status) {
      void refreshAtomicAgentStatus()
    }
  }, [environment, status])

  const target = environment?.target ?? status?.target ?? 'local_sandbox'
  const isRemote = target === 'remote_vm'
  const bwrapAvailable =
    environment?.bwrapAvailable ?? status?.bwrapAvailable ?? true
  const remoteConfigured = Boolean(
    environment?.remoteVm.baseUrl || status?.remoteConfigured
  )
  const allowTurbo = Boolean(environment?.allowTurbo ?? status?.allowTurbo)
  const defaultTurbo = Boolean(environment?.defaultTurbo ?? status?.defaultTurbo)
  const folderCount = environment?.folders.length ?? 0

  const label = isRemote
    ? environment?.remoteVm.name || status?.remoteVmName || 'Proxmox VM'
    : 'Local Sandbox'

  const subLabel = isRemote
    ? !remoteConfigured
      ? 'Not configured'
      : allowTurbo && defaultTurbo
        ? 'Turbo'
        : allowTurbo
          ? 'Turbo ready'
          : 'Safe'
    : !bwrapAvailable
      ? 'bwrap missing'
      : folderCount === 0
        ? 'Private only'
        : `${folderCount} ${folderCount === 1 ? 'folder' : 'folders'}`

  const hasWarning = isRemote ? !remoteConfigured : !bwrapAvailable

  return (
    <>
      <button
        type="button"
        data-testid="atomic-agent-environment-badge"
        onClick={() => setOpen(true)}
        className={cn(
          'inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
          hasWarning
            ? 'border-amber-500/45 bg-amber-500/10 text-amber-700 dark:text-amber-300'
            : isRemote
              ? 'border-primary/35 bg-primary/8 text-foreground'
              : 'border-border bg-background/70 text-foreground',
          className
        )}
        title="Configure Agent Environment, Sandbox Folders, Tools, and Guard Rules"
      >
        {isRemote ? (
          <Server className="size-3.5 shrink-0 text-primary" aria-hidden />
        ) : hasWarning ? (
          <ShieldAlert
            className="size-3.5 shrink-0 text-amber-500"
            aria-hidden
          />
        ) : (
          <ShieldCheck
            className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400"
            aria-hidden
          />
        )}
        <span className="max-w-[11rem] truncate">{label}</span>
        <span
          className={cn(
            'rounded-full px-1.5 py-0.5 text-[10px] leading-none font-medium',
            hasWarning
              ? 'bg-amber-500/20 text-amber-800 dark:text-amber-200'
              : isRemote && allowTurbo
                ? 'bg-primary/15 text-primary'
                : 'bg-muted text-muted-foreground'
          )}
        >
          {subLabel}
        </span>
      </button>

      <AtomicAgentEnvironmentDialog open={open} onOpenChange={setOpen} />
    </>
  )
}

export function AtomicAgentEnvironmentDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const [tab, setTab] = useState<DialogTab>('environment')
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)

  // Editable draft state
  const [target, setTarget] = useState<AgentTargetKind>('local_sandbox')
  const [folders, setFolders] = useState<GrantedFolder[]>([])
  const [manualFolderPath, setManualFolderPath] = useState('')
  const [capabilities, setCapabilities] = useState<AgentCapabilitiesConfig>({
    browser: true,
    subagents: true,
    github: true,
    lsp: true,
    webSearch: true,
  })
  const [vmName, setVmName] = useState('Proxmox Agent VM')
  const [vmBaseUrl, setVmBaseUrl] = useState('')
  const [vmApiKey, setVmApiKey] = useState('')
  const [vmHasApiKey, setVmHasApiKey] = useState(false)
  const [clearRemoteApiKey, setClearRemoteApiKey] = useState(false)
  const [vmOllamaBaseUrl, setVmOllamaBaseUrl] = useState('')
  const [vmAllowTurbo, setVmAllowTurbo] = useState(true)
  const [vmDefaultTurbo, setVmDefaultTurbo] = useState(true)

  const [githubToken, setGithubToken] = useState('')
  const [hasGithubToken, setHasGithubToken] = useState(false)
  const [clearGithubToken, setClearGithubToken] = useState(false)

  const [guardRules, setGuardRules] = useState('')
  const [guardDirty, setGuardDirty] = useState(false)
  const [guardOnFailure, setGuardOnFailure] = useState<'ask' | 'block'>('ask')

  const [bwrapAvailable, setBwrapAvailable] = useState(true)
  const [sandboxWorkspacePath, setSandboxWorkspacePath] = useState('')

  const [testingVm, setTestingVm] = useState(false)
  const [testResult, setTestResult] = useState<{
    ok: boolean
    message: string
  } | null>(null)

  const hydrateFromView = useCallback((env: AgentEnvironmentPublicView) => {
    setTarget(env.target)
    setFolders(env.folders)
    setCapabilities(env.capabilities)
    setVmName(env.remoteVm.name || 'Proxmox Agent VM')
    setVmBaseUrl(env.remoteVm.baseUrl || '')
    setVmApiKey('')
    setVmHasApiKey(env.remoteVm.hasApiKey)
    setClearRemoteApiKey(false)
    setVmOllamaBaseUrl(env.remoteVm.ollamaBaseUrl || '')
    setVmAllowTurbo(env.remoteVm.allowTurbo)
    setVmDefaultTurbo(env.remoteVm.defaultTurbo)
    setGithubToken('')
    setHasGithubToken(env.hasGithubToken)
    setClearGithubToken(false)
    setGuardOnFailure(env.guardOnFailure === 'block' ? 'block' : 'ask')
    setBwrapAvailable(env.bwrapAvailable)
    setSandboxWorkspacePath(env.sandboxWorkspacePath)
  }, [])

  useEffect(() => {
    if (!open) return
    let active = true
    setLoading(true)
    setTestResult(null)
    setGuardDirty(false)
    Promise.all([refreshAtomicAgentEnvironment(), getAtomicAgentGuardRules()])
      .then(([env, rules]) => {
        if (!active) return
        if (env) hydrateFromView(env)
        setGuardRules(rules)
      })
      .catch((err) => {
        if (!active) return
        toast.error(
          `Failed to load agent environment: ${err instanceof Error ? err.message : String(err)}`
        )
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [open, hydrateFromView])

  const addFolderPath = (rawPath: string) => {
    const trimmed = rawPath.trim()
    if (!trimmed) return
    if (folders.some((f) => f.path === trimmed)) {
      toast.info('That folder is already granted.')
      return
    }
    setFolders((prev) => [...prev, { path: trimmed, access: 'ro' }])
  }

  const handleBrowseFolder = async () => {
    try {
      const selected = await getServiceHub()
        .dialog()
        .open({ directory: true, multiple: false })
      if (typeof selected === 'string' && selected.trim()) {
        addFolderPath(selected)
      }
    } catch (err) {
      toast.error(
        `Could not open folder picker: ${err instanceof Error ? err.message : String(err)}`
      )
    }
  }

  const setFolderAccess = (index: number, access: FolderAccess) => {
    setFolders((prev) =>
      prev.map((item, i) => (i === index ? { ...item, access } : item))
    )
  }

  const removeFolder = (index: number) => {
    setFolders((prev) => prev.filter((_, i) => i !== index))
  }

  const handleTestVm = async () => {
    if (!vmBaseUrl.trim()) {
      setTestResult({
        ok: false,
        message: 'Enter your Proxmox VM agent URL first (e.g. http://192.168.1.50:8787).',
      })
      return
    }
    setTestingVm(true)
    setTestResult(null)
    try {
      const res = await testAtomicAgentRemoteVm(
        vmBaseUrl.trim(),
        vmApiKey.trim() || undefined
      )
      setTestResult({ ok: res.ok, message: res.message })
      if (res.ok) {
        toast.success(res.message)
      } else {
        toast.error(res.message)
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setTestResult({
        ok: false,
        message: msg,
      })
      toast.error(msg)
    } finally {
      setTestingVm(false)
    }
  }

  const handleSave = async () => {
    setSaving(true)
    try {
      const updated = await saveAtomicAgentEnvironmentAndRefresh({
        target,
        folders,
        capabilities,
        remoteVm: {
          name: vmName.trim() || 'Proxmox Agent VM',
          baseUrl: vmBaseUrl.trim(),
          apiKey: vmApiKey.trim(),
          allowTurbo: vmAllowTurbo,
          defaultTurbo: vmAllowTurbo ? vmDefaultTurbo : false,
          ollamaBaseUrl: vmOllamaBaseUrl.trim(),
        },
        githubToken: githubToken.trim(),
        clearRemoteApiKey,
        clearGithubToken,
        guardOnFailure,
      })
      if (guardDirty) {
        await saveAtomicAgentGuardRules(guardRules)
      }
      hydrateFromView(updated)
      setGuardDirty(false)
      toast.success('Agent environment saved')
      onOpenChange(false)
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : String(err)
      )
    } finally {
      setSaving(false)
    }
  }

  const tabs: Array<{ id: DialogTab; label: string }> = [
    { id: 'environment', label: 'Environment' },
    { id: 'folders', label: `Folders (${folders.length})` },
    { id: 'tools', label: 'Tools' },
    { id: 'guard', label: 'Guard Rules' },
  ]

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[85vh] flex-col sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ShieldCheck className="size-4 text-primary" aria-hidden />
            <span>Agent Environment &amp; Isolation</span>
          </DialogTitle>
          <DialogDescription>
            Control where Atomic Agent runs, which host folders it can access,
            enabled tools, and security guard rules.
          </DialogDescription>
        </DialogHeader>

        {/* Tab strip */}
        <div
          role="tablist"
          className="grid grid-cols-4 gap-1 rounded-lg bg-muted p-1 text-xs font-medium"
        >
          {tabs.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={tab === item.id}
              onClick={() => setTab(item.id)}
              className={cn(
                'cursor-pointer rounded-md px-2.5 py-1.5 transition-colors',
                tab === item.id
                  ? 'bg-background text-foreground shadow-xs'
                  : 'text-muted-foreground hover:text-foreground'
              )}
            >
              {item.label}
            </button>
          ))}
        </div>

        {/* Tab body */}
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto py-1 pr-1">
          {loading ? (
            <div className="flex items-center justify-center py-12 text-sm text-muted-foreground">
              <Loader2 className="mr-2 size-4 animate-spin" aria-hidden />
              Loading environment configuration…
            </div>
          ) : tab === 'environment' ? (
            <div className="space-y-4">
              <div className="grid gap-3 sm:grid-cols-2">
                <button
                  type="button"
                  onClick={() => setTarget('local_sandbox')}
                  className={cn(
                    'flex cursor-pointer flex-col items-start gap-1.5 rounded-xl border p-3.5 text-left transition-colors',
                    target === 'local_sandbox'
                      ? 'border-primary bg-primary/5'
                      : 'border-border hover:bg-muted/50'
                  )}
                >
                  <div className="flex w-full items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 text-sm font-medium">
                      <ShieldCheck
                        className="size-4 text-emerald-600 dark:text-emerald-400"
                        aria-hidden
                      />
                      Local Strict Sandbox
                    </span>
                    <span className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                      No Turbo
                    </span>
                  </div>
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    Linux <code className="rounded bg-muted px-1">bwrap</code>{' '}
                    containment. Hides your home folder behind an empty{' '}
                    <code className="rounded bg-muted px-1">tmpfs</code> and
                    mounts only the folders you explicitly grant.
                  </p>
                  <div className="mt-1 flex items-center gap-1.5 text-[11px]">
                    {bwrapAvailable ? (
                      <>
                        <CheckCircle2
                          className="size-3.5 text-emerald-600 dark:text-emerald-400"
                          aria-hidden
                        />
                        <span className="text-emerald-700 dark:text-emerald-300">
                          bubblewrap (bwrap) detected
                        </span>
                      </>
                    ) : (
                      <>
                        <CircleAlert
                          className="size-3.5 text-amber-500"
                          aria-hidden
                        />
                        <span className="text-amber-700 dark:text-amber-300">
                          Install <code className="rounded bg-muted px-1">bubblewrap</code> first
                        </span>
                      </>
                    )}
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => setTarget('remote_vm')}
                  className={cn(
                    'flex cursor-pointer flex-col items-start gap-1.5 rounded-xl border p-3.5 text-left transition-colors',
                    target === 'remote_vm'
                      ? 'border-primary bg-primary/5'
                      : 'border-border hover:bg-muted/50'
                  )}
                >
                  <div className="flex w-full items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 text-sm font-medium">
                      <Server className="size-4 text-primary" aria-hidden />
                      Remote Proxmox VM
                    </span>
                    <span className="rounded-full bg-primary/15 px-2 py-0.5 text-[10px] font-medium text-primary">
                      Turbo OK
                    </span>
                  </div>
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    Runs inside your dedicated Proxmox VM over LAN with full VM
                    isolation. Supports autonomous Turbo mode (like Antigravity
                    cloud sessions) for GitHub &amp; coding tasks.
                  </p>
                  <div className="mt-1 text-[11px] text-muted-foreground">
                    Provision VM via{' '}
                    <code className="rounded bg-muted px-1">
                      scripts/setup-proxmox-agent-vm.sh
                    </code>
                  </div>
                </button>
              </div>

              {target === 'local_sandbox' ? (
                <div className="rounded-xl border border-border bg-muted/35 p-3.5 text-xs leading-relaxed text-muted-foreground">
                  <div className="font-medium text-foreground">
                    Local security guarantees
                  </div>
                  <ul className="mt-1.5 list-disc space-y-1 pl-4">
                    <li>
                      <strong>Turbo mode is permanently disabled</strong> on
                      local sessions (hard-enforced in Rust and UI).
                    </li>
                    <li>
                      Private sandbox workspace:{' '}
                      <code className="rounded bg-muted px-1 text-foreground">
                        {sandboxWorkspacePath ||
                          '<install-root>/profile/atomic-agent/workspace'}
                      </code>
                    </li>
                    <li>
                      System paths (<code className="rounded bg-muted px-1">/usr</code>,{' '}
                      <code className="rounded bg-muted px-1">/etc</code>) are
                      mounted read-only; SSH keys, GPG, browser profiles, and
                      unrelated <code className="rounded bg-muted px-1">$HOME</code>{' '}
                      files are invisible to the agent.
                    </li>
                  </ul>
                </div>
              ) : (
                <div className="space-y-3 rounded-xl border border-border p-3.5">
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1">
                      <label className="text-xs font-medium text-foreground">
                        VM Display Name
                      </label>
                      <Input
                        value={vmName}
                        onChange={(e) => setVmName(e.target.value)}
                        placeholder="Proxmox Agent VM"
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="text-xs font-medium text-foreground">
                        Agent Server URL
                      </label>
                      <Input
                        value={vmBaseUrl}
                        onChange={(e) => setVmBaseUrl(e.target.value)}
                        placeholder="http://192.168.1.50:8787"
                      />
                    </div>
                  </div>

                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1">
                      <div className="flex items-center justify-between">
                        <label className="text-xs font-medium text-foreground">
                          VM API Key
                        </label>
                        {vmHasApiKey && !clearRemoteApiKey && (
                          <button
                            type="button"
                            className="cursor-pointer text-[11px] text-destructive hover:underline"
                            onClick={() => {
                              setClearRemoteApiKey(true)
                              setVmApiKey('')
                            }}
                          >
                            Clear saved key
                          </button>
                        )}
                      </div>
                      <Input
                        type="password"
                        value={vmApiKey}
                        onChange={(e) => {
                          setVmApiKey(e.target.value)
                          setClearRemoteApiKey(false)
                        }}
                        placeholder={
                          vmHasApiKey && !clearRemoteApiKey
                            ? 'Saved (leave blank to keep)'
                            : 'Paste ATOMIC_AGENT_API_KEY'
                        }
                      />
                    </div>

                    <div className="space-y-1">
                      <label className="text-xs font-medium text-foreground">
                        Desktop Ollama URL from VM (optional)
                      </label>
                      <Input
                        value={vmOllamaBaseUrl}
                        onChange={(e) => setVmOllamaBaseUrl(e.target.value)}
                        placeholder="http://192.168.1.10:11434"
                      />
                      <p className="text-[11px] text-muted-foreground">
                        If set, rewrites local{' '}
                        <code className="rounded bg-muted px-1">127.0.0.1:11434</code>{' '}
                        so the VM calls your RTX 3090 Ollama over LAN.
                      </p>
                    </div>
                  </div>

                  <div className="space-y-2.5 border-t border-border pt-3">
                    <div className="flex items-center justify-between gap-3">
                      <div className="space-y-0.5">
                        <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                          <Zap className="size-3.5 text-primary" aria-hidden />
                          Allow Turbo Mode on this VM
                        </div>
                        <p className="text-[11px] text-muted-foreground">
                          Permits autonomous shell &amp; file execution inside
                          the VM without per-step prompts.
                        </p>
                      </div>
                      <Switch
                        checked={vmAllowTurbo}
                        onCheckedChange={(checked) => {
                          setVmAllowTurbo(checked)
                          if (!checked) setVmDefaultTurbo(false)
                        }}
                      />
                    </div>

                    <div className="flex items-center justify-between gap-3">
                      <div className="space-y-0.5">
                        <div className="text-xs font-medium text-foreground">
                          Default VM sessions to Turbo
                        </div>
                        <p className="text-[11px] text-muted-foreground">
                          Matches Antigravity cloud sessions: new VM tasks start
                          in Turbo automatically.
                        </p>
                      </div>
                      <Switch
                        checked={vmAllowTurbo && vmDefaultTurbo}
                        disabled={!vmAllowTurbo}
                        onCheckedChange={setVmDefaultTurbo}
                      />
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2.5 border-t border-border pt-3">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={testingVm}
                      onClick={() => void handleTestVm()}
                    >
                      {testingVm && (
                        <Loader2
                          className="mr-1.5 size-3.5 animate-spin"
                          aria-hidden
                        />
                      )}
                      Test Connection
                    </Button>
                    {testResult && (
                      <span
                        className={cn(
                          'flex items-center gap-1 text-xs',
                          testResult.ok
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : 'text-destructive'
                        )}
                      >
                        {testResult.ok ? (
                          <CheckCircle2 className="size-3.5 shrink-0" aria-hidden />
                        ) : (
                          <CircleAlert className="size-3.5 shrink-0" aria-hidden />
                        )}
                        {testResult.message}
                      </span>
                    )}
                  </div>
                </div>
              )}
            </div>
          ) : tab === 'folders' ? (
            <div className="space-y-3">
              {target === 'remote_vm' && (
                <div className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                  Host folder mounts apply only to the{' '}
                  <strong>Local Strict Sandbox</strong>. When targeting your
                  Proxmox VM, local host folders stay completely unmounted.
                </div>
              )}

              <div className="rounded-xl border border-border bg-muted/30 p-3 text-xs">
                <div className="font-medium text-foreground">
                  Always available: Agent Private Workspace (Read-Write)
                </div>
                <div className="mt-0.5 font-mono text-[11px] text-muted-foreground break-all">
                  {sandboxWorkspacePath ||
                    '<install-root>/profile/atomic-agent/workspace'}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => void handleBrowseFolder()}
                >
                  <FolderPlus className="mr-1.5 size-3.5" aria-hidden />
                  Grant Host Folder…
                </Button>
                <div className="flex min-w-[200px] flex-1 items-center gap-1.5">
                  <Input
                    value={manualFolderPath}
                    onChange={(e) => setManualFolderPath(e.target.value)}
                    placeholder="/home/you/Projects/my-repo"
                    className="h-8 text-xs"
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && manualFolderPath.trim()) {
                        e.preventDefault()
                        addFolderPath(manualFolderPath)
                        setManualFolderPath('')
                      }
                    }}
                  />
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={!manualFolderPath.trim()}
                    onClick={() => {
                      addFolderPath(manualFolderPath)
                      setManualFolderPath('')
                    }}
                  >
                    Add
                  </Button>
                </div>
              </div>

              {folders.length === 0 ? (
                <div className="rounded-xl border border-dashed border-border py-8 text-center text-xs text-muted-foreground">
                  No host folders granted yet. The agent can only see its own
                  private workspace.
                </div>
              ) : (
                <div className="space-y-2">
                  {folders.map((folder, index) => (
                    <div
                      key={folder.path}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card px-3 py-2"
                    >
                      <div className="flex min-w-0 flex-1 items-center gap-2">
                        <Folder
                          className="size-4 shrink-0 text-muted-foreground"
                          aria-hidden
                        />
                        <span className="truncate font-mono text-xs text-foreground">
                          {folder.path}
                        </span>
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        <div className="inline-flex rounded-md border border-border bg-muted p-0.5 text-[11px]">
                          <button
                            type="button"
                            onClick={() => setFolderAccess(index, 'ro')}
                            className={cn(
                              'cursor-pointer rounded px-2 py-0.5 font-medium transition-colors',
                              folder.access === 'ro'
                                ? 'bg-background text-foreground shadow-xs'
                                : 'text-muted-foreground hover:text-foreground'
                            )}
                          >
                            Read-Only
                          </button>
                          <button
                            type="button"
                            onClick={() => setFolderAccess(index, 'rw')}
                            className={cn(
                              'cursor-pointer rounded px-2 py-0.5 font-medium transition-colors',
                              folder.access === 'rw'
                                ? 'bg-background text-foreground shadow-xs'
                                : 'text-muted-foreground hover:text-foreground'
                            )}
                          >
                            Read &amp; Write
                          </button>
                        </div>

                        <Button
                          type="button"
                          size="icon-xs"
                          variant="ghost"
                          aria-label={`Remove ${folder.path}`}
                          onClick={() => removeFolder(index)}
                        >
                          <Trash2 className="size-3.5 text-muted-foreground hover:text-destructive" />
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              <p className="text-[11px] leading-relaxed text-muted-foreground">
                Sensitive roots (<code className="rounded bg-muted px-1">/</code>,{' '}
                <code className="rounded bg-muted px-1">$HOME</code>,{' '}
                <code className="rounded bg-muted px-1">~/.ssh</code>,{' '}
                <code className="rounded bg-muted px-1">~/.gnupg</code>,{' '}
                <code className="rounded bg-muted px-1">~/.config/gh</code>,
                browser profiles) are always rejected. Inside Read &amp; Write
                repositories, <code className="rounded bg-muted px-1">.git/hooks</code>{' '}
                is automatically overlaid Read-Only.
              </p>
            </div>
          ) : tab === 'tools' ? (
            <div className="space-y-3">
              <CapabilityToggleRow
                icon={<Globe className="size-4 text-primary" aria-hidden />}
                title="Playwright Browser Automation"
                description="Let the agent browse, click, fill forms, and take screenshots in its own isolated Chromium profile (never attaches to your personal browser)."
                checked={capabilities.browser}
                onCheckedChange={(browser) =>
                  setCapabilities((prev) => ({ ...prev, browser }))
                }
              />
              <CapabilityToggleRow
                icon={<Sparkles className="size-4 text-primary" aria-hidden />}
                title="Subagents / Parallel Workers"
                description="Spawn focused child agents for parallel codebase search, research, and code review."
                checked={capabilities.subagents}
                onCheckedChange={(subagents) =>
                  setCapabilities((prev) => ({ ...prev, subagents }))
                }
              />
              <CapabilityToggleRow
                icon={<Github className="size-4 text-primary" aria-hidden />}
                title="GitHub (gh) Integration"
                description="Enable repository, issue, PR, and Actions workflows via a dedicated scoped token (never mounts ~/.config/gh)."
                checked={capabilities.github}
                onCheckedChange={(github) =>
                  setCapabilities((prev) => ({ ...prev, github }))
                }
              >
                {capabilities.github && (
                  <div className="mt-2.5 space-y-1 border-t border-border/70 pt-2.5">
                    {target === 'remote_vm' ? (
                      <p className="text-[11px] leading-relaxed text-muted-foreground">
                        Atomic Agent restricts{' '}
                        <code className="rounded bg-muted px-1">/api/secrets</code>{' '}
                        to localhost, so for a Remote VM add{' '}
                        <code className="rounded bg-muted px-1">
                          GITHUB_TOKEN=github_pat_...
                        </code>{' '}
                        directly to{' '}
                        <code className="rounded bg-muted px-1">
                          /etc/atomic-agent/env
                        </code>{' '}
                        on the VM and run{' '}
                        <code className="rounded bg-muted px-1">
                          sudo systemctl restart atomic-agent
                        </code>
                        .
                      </p>
                    ) : (
                      <>
                        <div className="flex items-center justify-between">
                          <label className="text-[11px] font-medium text-foreground">
                            Scoped GITHUB_TOKEN (optional)
                          </label>
                          {hasGithubToken && !clearGithubToken && (
                            <button
                              type="button"
                              className="cursor-pointer text-[11px] text-destructive hover:underline"
                              onClick={() => {
                                setClearGithubToken(true)
                                setGithubToken('')
                              }}
                            >
                              Clear saved token
                            </button>
                          )}
                        </div>
                        <Input
                          type="password"
                          value={githubToken}
                          onChange={(e) => {
                            setGithubToken(e.target.value)
                            setClearGithubToken(false)
                          }}
                          placeholder={
                            hasGithubToken && !clearGithubToken
                              ? 'Saved (leave blank to keep)'
                              : 'github_pat_... (fine-grained token)'
                          }
                          className="h-8 text-xs"
                        />
                      </>
                    )}
                  </div>
                )}
              </CapabilityToggleRow>
              <CapabilityToggleRow
                icon={<Search className="size-4 text-primary" aria-hidden />}
                title="Web Search & Fetch"
                description="Allow the agent to search documentation and fetch web pages."
                checked={capabilities.webSearch}
                onCheckedChange={(webSearch) =>
                  setCapabilities((prev) => ({ ...prev, webSearch }))
                }
              />
              <CapabilityToggleRow
                icon={<Code2 className="size-4 text-primary" aria-hidden />}
                title="LSP Code Diagnostics"
                description="Expose language server diagnostics, definitions, and hover info to the agent."
                checked={capabilities.lsp}
                onCheckedChange={(lsp) =>
                  setCapabilities((prev) => ({ ...prev, lsp }))
                }
              />
              <div className="rounded-lg border border-border bg-muted/30 px-3 py-2 text-[11px] text-muted-foreground">
                <strong>Multimodal input:</strong> Images attached in Agent mode
                are staged for vision-capable models (e.g., Mistral 5 Nano,
                Gemma 4). Audio/video or images on text-only models are skipped
                cleanly with a warning.
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                  <FileText className="size-3.5 text-primary" aria-hidden />
                  Plain-English Security Rules (guard.md)
                </div>
                <div className="flex items-center gap-2 text-xs">
                  <span className="text-muted-foreground">
                    If guard check fails:
                  </span>
                  <div className="inline-flex rounded-md border border-border bg-muted p-0.5 text-[11px]">
                    <button
                      type="button"
                      onClick={() => setGuardOnFailure('ask')}
                      className={cn(
                        'cursor-pointer rounded px-2 py-0.5 font-medium transition-colors',
                        guardOnFailure === 'ask'
                          ? 'bg-background text-foreground shadow-xs'
                          : 'text-muted-foreground hover:text-foreground'
                      )}
                    >
                      Ask me
                    </button>
                    <button
                      type="button"
                      onClick={() => setGuardOnFailure('block')}
                      className={cn(
                        'cursor-pointer rounded px-2 py-0.5 font-medium transition-colors',
                        guardOnFailure === 'block'
                          ? 'bg-background text-foreground shadow-xs'
                          : 'text-muted-foreground hover:text-foreground'
                      )}
                    >
                      Hard block
                    </button>
                  </div>
                </div>
              </div>

              <Textarea
                value={guardRules}
                onChange={(e) => {
                  setGuardRules(e.target.value)
                  setGuardDirty(true)
                }}
                rows={12}
                className="min-h-[240px] font-mono text-xs leading-relaxed"
                placeholder="# Agent Security Guard Rules..."
              />
              <p className="text-[11px] text-muted-foreground">
                Saved directly to your portable profile&apos;s{' '}
                <code className="rounded bg-muted px-1">guard.md</code> and
                enforced before risky actions run.
              </p>
            </div>
          )}
        </div>

        <DialogFooter className="border-t border-border pt-3">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={saving}
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={loading || saving}
            onClick={() => void handleSave()}
          >
            {saving && (
              <Loader2 className="mr-1.5 size-3.5 animate-spin" aria-hidden />
            )}
            Save &amp; Apply
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function CapabilityToggleRow({
  icon,
  title,
  description,
  checked,
  onCheckedChange,
  children,
}: {
  icon: React.ReactNode
  title: string
  description: string
  checked: boolean
  onCheckedChange: (checked: boolean) => void
  children?: React.ReactNode
}) {
  return (
    <div className="rounded-xl border border-border bg-card p-3">
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-2.5">
          <div className="mt-0.5 shrink-0">{icon}</div>
          <div className="min-w-0 space-y-0.5">
            <div className="text-xs font-medium text-foreground">{title}</div>
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              {description}
            </p>
          </div>
        </div>
        <Switch checked={checked} onCheckedChange={onCheckedChange} />
      </div>
      {children}
    </div>
  )
}
