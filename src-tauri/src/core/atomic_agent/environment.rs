//! Agent execution environment, strict Linux `bwrap` local containment,
//! switchable remote Proxmox VM target, `guard.md` security rules, and
//! hard no-local-Turbo policy enforcement.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

pub const SANDBOX_HOME_DIR: &str = "/home/atomic-agent";
pub const SANDBOX_WORKSPACE_DIR: &str = "/home/atomic-agent/workspace";
pub const SANDBOX_STATE_DIR: &str = "/atomic-agent-state";
pub const SANDBOX_AGENT_BIN_DIR: &str = "/opt/atomic-agent";

const ENV_FILE_NAME: &str = "agent-environment.json";
const GUARD_FILE_NAME: &str = "guard.md";

fn default_true() -> bool {
    true
}

fn default_vm_name() -> String {
    "Proxmox Sandbox VM".to_string()
}

fn default_guard_on_failure() -> String {
    "ask".to_string()
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentTargetKind {
    #[default]
    LocalSandbox,
    RemoteVm,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FolderAccess {
    Ro,
    Rw,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GrantedFolder {
    pub path: String,
    pub access: FolderAccess,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentCapabilitiesConfig {
    #[serde(default = "default_true")]
    pub browser: bool,
    #[serde(default = "default_true")]
    pub subagents: bool,
    #[serde(default = "default_true")]
    pub github: bool,
    #[serde(default)]
    pub lsp: bool,
    #[serde(default = "default_true")]
    pub web_search: bool,
}

impl Default for AgentCapabilitiesConfig {
    fn default() -> Self {
        Self {
            browser: true,
            subagents: true,
            github: true,
            lsp: false,
            web_search: true,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteVmConfig {
    #[serde(default = "default_vm_name")]
    pub name: String,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub api_key: String,
    #[serde(default = "default_true")]
    pub allow_turbo: bool,
    #[serde(default = "default_true")]
    pub default_turbo: bool,
    #[serde(default)]
    pub ollama_base_url: String,
}

impl Default for RemoteVmConfig {
    fn default() -> Self {
        Self {
            name: default_vm_name(),
            base_url: String::new(),
            api_key: String::new(),
            allow_turbo: true,
            default_turbo: true,
            ollama_base_url: String::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentEnvironmentConfig {
    #[serde(default)]
    pub target: AgentTargetKind,
    #[serde(default)]
    pub folders: Vec<GrantedFolder>,
    #[serde(default)]
    pub capabilities: AgentCapabilitiesConfig,
    #[serde(default)]
    pub remote_vm: RemoteVmConfig,
    #[serde(default)]
    pub github_token: String,
    #[serde(default = "default_guard_on_failure")]
    pub guard_on_failure: String,
}

impl Default for AgentEnvironmentConfig {
    fn default() -> Self {
        Self {
            target: AgentTargetKind::LocalSandbox,
            folders: Vec::new(),
            capabilities: AgentCapabilitiesConfig::default(),
            remote_vm: RemoteVmConfig::default(),
            github_token: String::new(),
            guard_on_failure: default_guard_on_failure(),
        }
    }
}

/// Update payload accepted from the frontend; empty secret fields preserve
/// existing saved secrets unless their explicit `clear*` flag is set.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveAgentEnvironmentRequest {
    pub target: AgentTargetKind,
    #[serde(default)]
    pub folders: Vec<GrantedFolder>,
    #[serde(default)]
    pub capabilities: AgentCapabilitiesConfig,
    #[serde(default)]
    pub remote_vm: RemoteVmConfig,
    #[serde(default)]
    pub github_token: String,
    #[serde(default)]
    pub clear_remote_api_key: bool,
    #[serde(default)]
    pub clear_github_token: bool,
    #[serde(default = "default_guard_on_failure")]
    pub guard_on_failure: String,
}

/// Frontend-safe view of `AgentEnvironmentConfig` that never echoes raw secrets.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentEnvironmentPublicView {
    pub target: AgentTargetKind,
    pub folders: Vec<GrantedFolder>,
    pub capabilities: AgentCapabilitiesConfig,
    pub remote_vm: RemoteVmPublicView,
    pub has_github_token: bool,
    pub guard_on_failure: String,
    pub allow_turbo: bool,
    pub default_turbo: bool,
    pub bwrap_available: bool,
    pub sandbox_workspace_path: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteVmPublicView {
    pub name: String,
    pub base_url: String,
    pub has_api_key: bool,
    pub allow_turbo: bool,
    pub default_turbo: bool,
    pub ollama_base_url: String,
}

impl AgentEnvironmentConfig {
    /// Turbo (`bypass`) is NEVER allowed on local sessions — only on an
    /// isolated Remote VM when explicitly enabled.
    pub fn allows_turbo(&self) -> bool {
        self.target == AgentTargetKind::RemoteVm && self.remote_vm.allow_turbo
    }

    pub fn defaults_to_turbo(&self) -> bool {
        self.allows_turbo() && self.remote_vm.default_turbo
    }

    pub fn to_public_view(&self, state_dir: &Path, bwrap_available: bool) -> AgentEnvironmentPublicView {
        AgentEnvironmentPublicView {
            target: self.target,
            folders: self.folders.clone(),
            capabilities: self.capabilities.clone(),
            remote_vm: RemoteVmPublicView {
                name: self.remote_vm.name.clone(),
                base_url: self.remote_vm.base_url.clone(),
                has_api_key: !self.remote_vm.api_key.trim().is_empty(),
                allow_turbo: self.remote_vm.allow_turbo,
                default_turbo: self.remote_vm.default_turbo,
                ollama_base_url: self.remote_vm.ollama_base_url.clone(),
            },
            has_github_token: !self.github_token.trim().is_empty(),
            guard_on_failure: normalize_guard_on_failure(&self.guard_on_failure),
            allow_turbo: self.allows_turbo(),
            default_turbo: self.defaults_to_turbo(),
            bwrap_available,
            sandbox_workspace_path: state_dir.join("workspace").to_string_lossy().to_string(),
        }
    }

    /// Deterministic fingerprint of the local sandbox mount table so changing
    /// granted folders or RO/RW permissions triggers a clean sandbox restart.
    pub fn sandbox_fingerprint(&self) -> String {
        let mut parts: Vec<String> = self
            .folders
            .iter()
            .map(|f| {
                let mode = match f.access {
                    FolderAccess::Ro => "ro",
                    FolderAccess::Rw => "rw",
                };
                format!("{mode}:{}", f.path)
            })
            .collect();
        parts.sort();
        parts.join("|")
    }
}

pub fn normalize_guard_on_failure(value: &str) -> String {
    if value.trim().eq_ignore_ascii_case("block") {
        "block".to_string()
    } else {
        "ask".to_string()
    }
}

/// Hard policy gate enforcing "No Turbo for local sessions".
pub fn enforce_mode_policy(mode: &str, allow_turbo: bool) -> Result<(), String> {
    if mode.trim().eq_ignore_ascii_case("bypass") && !allow_turbo {
        return Err(
            "Turbo (bypass) mode is disabled for local sessions. Use Ask, Plan, or Auto-Edit locally, or switch to your isolated Proxmox VM target for Turbo mode."
                .into(),
        );
    }
    Ok(())
}

pub fn load_environment(state_dir: &Path) -> AgentEnvironmentConfig {
    let path = state_dir.join(ENV_FILE_NAME);
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return AgentEnvironmentConfig::default();
    };
    serde_json::from_str::<AgentEnvironmentConfig>(&raw).unwrap_or_default()
}

pub fn save_environment(
    state_dir: &Path,
    config: &AgentEnvironmentConfig,
    write_owner_only: fn(&Path, &str) -> Result<(), String>,
) -> Result<(), String> {
    std::fs::create_dir_all(state_dir)
        .map_err(|e| format!("Failed to create Atomic Agent state dir: {e}"))?;
    let serialized = serde_json::to_string_pretty(config)
        .map_err(|e| format!("Failed to serialize agent environment config: {e}"))?;
    write_owner_only(&state_dir.join(ENV_FILE_NAME), &serialized)
}

const SENSITIVE_HOME_SUBPATHS: &[&str] = &[
    ".ssh",
    ".gnupg",
    ".aws",
    ".azure",
    ".kube",
    ".docker",
    ".password-store",
    ".config/gh",
    ".config/gcloud",
    ".local/share/keyrings",
    ".mozilla",
    ".config/google-chrome",
    ".config/chromium",
];

/// Validate and canonicalize a host folder before granting it to the local
/// `bwrap` sandbox. Refuses `/`, `$HOME`, ancestors of `$HOME`, credential
/// stores, and the app's own portable/state directories.
pub fn validate_granted_folder(
    raw_path: &str,
    state_dir: &Path,
    portable_root: Option<&Path>,
    home_dir: Option<&Path>,
) -> Result<PathBuf, String> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return Err("Folder path cannot be empty".into());
    }
    let path = Path::new(trimmed);
    if !path.is_absolute() {
        return Err(format!("Granted folder must be an absolute path: {trimmed}"));
    }
    let canonical = std::fs::canonicalize(path)
        .map_err(|_| format!("Granted folder does not exist: {trimmed}"))?;
    if !canonical.is_dir() {
        return Err(format!("Granted path is not a directory: {trimmed}"));
    }
    if canonical.parent().is_none() {
        return Err("Refusing to grant the filesystem root '/'".into());
    }

    if let Some(home) = home_dir {
        let canonical_home = std::fs::canonicalize(home).unwrap_or_else(|_| home.to_path_buf());
        if canonical == canonical_home || canonical_home.starts_with(&canonical) {
            return Err(
                "Refusing to grant your entire home folder or an ancestor of it. Grant specific project/work folders instead."
                    .into(),
            );
        }
        for sub in SENSITIVE_HOME_SUBPATHS {
            let sensitive = canonical_home.join(sub);
            if canonical == sensitive || canonical.starts_with(&sensitive) {
                return Err(format!(
                    "Refusing to grant sensitive credential directory: {}",
                    canonical.display()
                ));
            }
        }
    }

    let canonical_state =
        std::fs::canonicalize(state_dir).unwrap_or_else(|_| state_dir.to_path_buf());
    if canonical == canonical_state
        || canonical.starts_with(&canonical_state)
        || canonical_state.starts_with(&canonical)
    {
        return Err(
            "Refusing to grant Atomic Agent's own state directory (or a parent containing it)."
                .into(),
        );
    }

    if let Some(root) = portable_root {
        let canonical_root = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
        if canonical == canonical_root
            || canonical.starts_with(&canonical_root)
            || canonical_root.starts_with(&canonical)
        {
            return Err(
                "Refusing to grant the Atomic Chat install folder (or a parent containing it)."
                    .into(),
            );
        }
    }

    Ok(canonical)
}

pub fn default_guard_md() -> String {
    r#"---
tools: [os.shell.run, skill.run_script, os.http.request, os.fs.write, os.fs.edit, os.fs.patch, os.fs.move, os.fs.trash, os.git.commit, os.git.push]
onFailure: ask
---
Block shell commands that print, inspect, or exfiltrate SSH keys, cloud credentials, API tokens, or .env files.
Block installing global system packages (pacman, sudo, npm -g, pip outside a virtualenv).
Block force-pushing or rewriting git history unless the user explicitly asked for it.
Block modifying files outside the agent workspace and explicitly granted Read-Write folders.
"#
    .to_string()
}

pub fn ensure_default_guard_md(
    state_dir: &Path,
    write_owner_only: fn(&Path, &str) -> Result<(), String>,
) -> Result<(), String> {
    let path = state_dir.join(GUARD_FILE_NAME);
    if !path.exists() {
        std::fs::create_dir_all(state_dir)
            .map_err(|e| format!("Failed to create Atomic Agent state dir: {e}"))?;
        write_owner_only(&path, &default_guard_md())?;
    }
    Ok(())
}

pub fn load_guard_md(state_dir: &Path) -> String {
    let path = state_dir.join(GUARD_FILE_NAME);
    std::fs::read_to_string(&path).unwrap_or_else(|_| default_guard_md())
}

pub fn save_guard_md(
    state_dir: &Path,
    content: &str,
    write_owner_only: fn(&Path, &str) -> Result<(), String>,
) -> Result<(), String> {
    std::fs::create_dir_all(state_dir)
        .map_err(|e| format!("Failed to create Atomic Agent state dir: {e}"))?;
    write_owner_only(&state_dir.join(GUARD_FILE_NAME), content)
}

/// Merge our Agent Environment capabilities and security baseline into Atomic
/// Agent's `config.json` without clobbering `llm` providers or other user keys.
pub fn merge_environment_into_agent_config(
    existing_json: Option<&str>,
    env: &AgentEnvironmentConfig,
) -> Result<String, String> {
    let mut root: Value = match existing_json {
        Some(raw) if !raw.trim().is_empty() => serde_json::from_str(raw).unwrap_or_else(|_| json!({})),
        _ => json!({}),
    };
    if !root.is_object() {
        root = json!({});
    }
    let root_obj = root.as_object_mut().expect("object");

    // `agent` section: enforce safe readScope, baseline approvalLevel, guardOnFailure.
    if !root_obj.get("agent").is_some_and(Value::is_object) {
        root_obj.insert("agent".into(), json!({}));
    }
    let agent = root_obj
        .get_mut("agent")
        .and_then(Value::as_object_mut)
        .expect("agent object");
    agent.insert("readScope".into(), json!("working-dir"));
    agent.insert("approvalLevel".into(), json!(1));
    if !agent.get("tools").is_some_and(Value::is_object) {
        agent.insert("tools".into(), json!({}));
    }
    if let Some(agent_tools) = agent.get_mut("tools").and_then(Value::as_object_mut) {
        // Always defer secondary tool schemas behind `tool.search` so local
        // Ollama turns stay fast instead of prefilling ~30k tokens on Turn 1.
        agent_tools.insert("search".into(), json!("on"));
    }
    if !agent.get("security").is_some_and(Value::is_object) {
        agent.insert("security".into(), json!({}));
    }
    if let Some(sec) = agent.get_mut("security").and_then(Value::as_object_mut) {
        sec.insert(
            "guardOnFailure".into(),
            json!(normalize_guard_on_failure(&env.guard_on_failure)),
        );
    }

    // `browser`: always isolate inside agent's own Chromium profile (never user's personal browser).
    if !root_obj.get("browser").is_some_and(Value::is_object) {
        root_obj.insert("browser".into(), json!({}));
    }
    if let Some(browser) = root_obj.get_mut("browser").and_then(Value::as_object_mut) {
        browser.insert("enabled".into(), json!(env.capabilities.browser));
        browser.insert("connect".into(), json!("agent"));
        browser.insert("headless".into(), json!("auto"));
        browser.insert("profile".into(), json!("agent"));
    }

    // `tools.lsp.enabled`
    if !root_obj.get("tools").is_some_and(Value::is_object) {
        root_obj.insert("tools".into(), json!({}));
    }
    if let Some(tools) = root_obj.get_mut("tools").and_then(Value::as_object_mut) {
        if !tools.get("lsp").is_some_and(Value::is_object) {
            tools.insert("lsp".into(), json!({}));
        }
        if let Some(lsp) = tools.get_mut("lsp").and_then(Value::as_object_mut) {
            lsp.insert("enabled".into(), json!(env.capabilities.lsp));
        }
    }

    // `web.search.enabled`
    if !root_obj.get("web").is_some_and(Value::is_object) {
        root_obj.insert("web".into(), json!({}));
    }
    if let Some(web) = root_obj.get_mut("web").and_then(Value::as_object_mut) {
        if !web.get("search").is_some_and(Value::is_object) {
            web.insert("search".into(), json!({}));
        }
        if let Some(search) = web.get_mut("search").and_then(Value::as_object_mut) {
            search.insert("enabled".into(), json!(env.capabilities.web_search));
        }
    }

    // `http`: keep read-only web searches/fetches prompt-free while still
    // gating outbound writes (POST/PUT/DELETE) and URL query-string data
    // exfiltration (`urlDataGuard: "data"`).
    if !root_obj.get("http").is_some_and(Value::is_object) {
        root_obj.insert("http".into(), json!({}));
    }
    if let Some(http) = root_obj.get_mut("http").and_then(Value::as_object_mut) {
        http.insert("approvalMode".into(), json!("writes"));
        http.insert("urlDataGuard".into(), json!("data"));
    }

    // `vision`: allow vision.describe whenever the active model supports images.
    if !root_obj.get("vision").is_some_and(Value::is_object) {
        root_obj.insert("vision".into(), json!({}));
    }
    if let Some(vision) = root_obj.get_mut("vision").and_then(Value::as_object_mut) {
        vision.insert("enabled".into(), json!(true));
        vision.insert("autoDetect".into(), json!(false));
    }

    // `git.remoteSync`: Atomic Agent's config switch that gates git clone/fetch/pull/push.
    if !root_obj.get("git").is_some_and(Value::is_object) {
        root_obj.insert("git".into(), json!({}));
    }
    if let Some(git) = root_obj.get_mut("git").and_then(Value::as_object_mut) {
        git.insert("remoteSync".into(), json!(env.capabilities.github));
    }

    // `github` hints preserved for Atomic Agent runtime & UI.
    if !root_obj.get("github").is_some_and(Value::is_object) {
        root_obj.insert("github".into(), json!({}));
    }
    if let Some(gh) = root_obj.get_mut("github").and_then(Value::as_object_mut) {
        gh.insert("enabled".into(), json!(env.capabilities.github));
    }

    serde_json::to_string_pretty(&root)
        .map_err(|e| format!("Failed to serialize Atomic Agent config.json: {e}"))
}

#[cfg(target_os = "linux")]
fn push_host_entry_ro(args: &mut Vec<String>, host_path: &str) {
    let path = Path::new(host_path);
    let Ok(meta) = std::fs::symlink_metadata(path) else {
        return;
    };
    if meta.file_type().is_symlink() {
        if let Ok(target) = std::fs::read_link(path) {
            args.push("--symlink".into());
            args.push(target.to_string_lossy().to_string());
            args.push(host_path.into());
        }
    } else {
        args.push("--ro-bind".into());
        args.push(host_path.into());
        args.push(host_path.into());
    }
}

/// Build the strict Linux `bubblewrap` (`bwrap`) command line that isolates the
/// local `atomic-agent` daemon:
/// - Replaces `/home` with an empty `tmpfs` (host `$HOME` does not exist inside!).
/// - Mounts `/usr`, `/etc`, `/lib*`, `/bin`, and the bundled `atomic-agent`
///   directory read-only.
/// - Mounts only the agent's private home/workspace, its state dir, and the
///   exact host folders explicitly granted by the user (each `--ro-bind` or
///   `--bind` with `.git/hooks` kept read-only).
/// - Uses `--die-with-parent` + `--unshare-pid` + `--new-session` so the agent
///   cannot inspect host desktop processes and dies immediately on app exit.
#[cfg(target_os = "linux")]
pub fn build_bwrap_args(
    agent_binary: &Path,
    state_dir: &Path,
    granted_folders: &[GrantedFolder],
    port: u16,
) -> Result<Vec<String>, String> {
    let agent_dir = agent_binary
        .parent()
        .ok_or_else(|| "Atomic Agent binary has no parent directory".to_string())?;
    let bin_name = agent_binary
        .file_name()
        .ok_or_else(|| "Atomic Agent binary has no filename".to_string())?
        .to_string_lossy()
        .to_string();

    let sandbox_home = state_dir.join("sandbox-home");
    let sandbox_workspace = state_dir.join("workspace");
    std::fs::create_dir_all(&sandbox_home)
        .map_err(|e| format!("Failed to create sandbox home dir: {e}"))?;
    std::fs::create_dir_all(&sandbox_workspace)
        .map_err(|e| format!("Failed to create sandbox workspace dir: {e}"))?;

    let mut args: Vec<String> = vec![
        "--die-with-parent".into(),
        "--new-session".into(),
        "--unshare-pid".into(),
        "--proc".into(),
        "/proc".into(),
        "--dev".into(),
        "/dev".into(),
        "--tmpfs".into(),
        "/tmp".into(),
        "--tmpfs".into(),
        "/run".into(),
        "--tmpfs".into(),
        "/home".into(),
    ];

    // Mount standard Linux runtime trees read-only so tools (node, python, git,
    // rg, chromium, TLS certs, DNS) function without write access to the OS.
    for sys_path in ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/etc", "/opt", "/sys"] {
        push_host_entry_ro(&mut args, sys_path);
    }
    if Path::new("/run/systemd/resolve").exists() {
        args.push("--ro-bind".into());
        args.push("/run/systemd/resolve".into());
        args.push("/run/systemd/resolve".into());
    }

    // Bundled atomic-agent binary & assets mounted read-only.
    args.push("--ro-bind".into());
    args.push(agent_dir.to_string_lossy().to_string());
    args.push(SANDBOX_AGENT_BIN_DIR.into());

    // Agent's private state dir, home dir, and default workspace.
    args.push("--bind".into());
    args.push(state_dir.to_string_lossy().to_string());
    args.push(SANDBOX_STATE_DIR.into());

    args.push("--bind".into());
    args.push(sandbox_home.to_string_lossy().to_string());
    args.push(SANDBOX_HOME_DIR.into());

    args.push("--bind".into());
    args.push(sandbox_workspace.to_string_lossy().to_string());
    args.push(SANDBOX_WORKSPACE_DIR.into());

    // Bind-mount ONLY explicitly granted host folders at their canonical paths.
    for folder in granted_folders {
        let canonical = match std::fs::canonicalize(&folder.path) {
            Ok(p) if p.is_dir() => p,
            _ => continue,
        };
        let path_str = canonical.to_string_lossy().to_string();
        match folder.access {
            FolderAccess::Ro => {
                args.push("--ro-bind".into());
                args.push(path_str.clone());
                args.push(path_str);
            }
            FolderAccess::Rw => {
                args.push("--bind".into());
                args.push(path_str.clone());
                args.push(path_str);
                // Protect `.git/hooks` read-only so a model cannot plant hooks
                // that execute outside the sandbox later.
                let git_hooks = canonical.join(".git").join("hooks");
                if git_hooks.is_dir() {
                    let hooks_str = git_hooks.to_string_lossy().to_string();
                    args.push("--ro-bind".into());
                    args.push(hooks_str.clone());
                    args.push(hooks_str);
                }
            }
        }
    }

    // Clean environment inside the sandbox: private HOME/XDG + state dir,
    // outer bwrap replaces inner bwrap so child shells run reliably.
    let sandbox_bin = format!("{SANDBOX_AGENT_BIN_DIR}/{bin_name}");
    let sandbox_path = format!("{SANDBOX_AGENT_BIN_DIR}/vendor:/usr/local/bin:/usr/bin:/bin");
    args.extend([
        "--setenv".into(),
        "HOME".into(),
        SANDBOX_HOME_DIR.into(),
        "--setenv".into(),
        "ATOMIC_AGENT_STATE_DIR".into(),
        SANDBOX_STATE_DIR.into(),
        "--setenv".into(),
        "ATOMIC_AGENT_SANDBOX".into(),
        "off".into(),
        "--setenv".into(),
        "XDG_CONFIG_HOME".into(),
        format!("{SANDBOX_HOME_DIR}/.config"),
        "--setenv".into(),
        "XDG_DATA_HOME".into(),
        format!("{SANDBOX_HOME_DIR}/.local/share"),
        "--setenv".into(),
        "XDG_CACHE_HOME".into(),
        format!("{SANDBOX_HOME_DIR}/.cache"),
        "--setenv".into(),
        "PATH".into(),
        sandbox_path,
        "--unsetenv".into(),
        "SSH_AUTH_SOCK".into(),
        "--unsetenv".into(),
        "DOCKER_HOST".into(),
        "--unsetenv".into(),
        "DBUS_SESSION_BUS_ADDRESS".into(),
        "--unsetenv".into(),
        "WAYLAND_DISPLAY".into(),
        "--unsetenv".into(),
        "DISPLAY".into(),
        "--chdir".into(),
        SANDBOX_WORKSPACE_DIR.into(),
        "--".into(),
        sandbox_bin,
        "serve".into(),
        "--host".into(),
        "127.0.0.1".into(),
        "--port".into(),
        port.to_string(),
        "--api-key-stdin".into(),
        "--no-parent-exit".into(),
    ]);

    Ok(args)
}

/// Normalize a thread's requested `working_dir` for the local strict sandbox:
/// only passes through a path that lies inside an explicitly granted folder;
/// otherwise runs inside the agent's own private sandbox workspace.
pub fn resolve_sandbox_working_dir(
    requested: Option<&str>,
    granted_folders: &[GrantedFolder],
) -> String {
    let Some(raw) = requested.map(str::trim).filter(|s| !s.is_empty()) else {
        return SANDBOX_WORKSPACE_DIR.to_string();
    };
    let Ok(req_canon) = std::fs::canonicalize(raw) else {
        return SANDBOX_WORKSPACE_DIR.to_string();
    };
    for folder in granted_folders {
        if let Ok(grant_canon) = std::fs::canonicalize(&folder.path) {
            if req_canon == grant_canon || req_canon.starts_with(&grant_canon) {
                return req_canon.to_string_lossy().to_string();
            }
        }
    }
    SANDBOX_WORKSPACE_DIR.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enforces_no_turbo_locally_and_allows_turbo_on_remote_vm() {
        assert!(enforce_mode_policy("bypass", false).is_err());
        assert!(enforce_mode_policy("default", false).is_ok());
        assert!(enforce_mode_policy("auto", false).is_ok());
        assert!(enforce_mode_policy("plan", false).is_ok());
        assert!(enforce_mode_policy("bypass", true).is_ok());

        let local_env = AgentEnvironmentConfig::default();
        assert!(!local_env.allows_turbo());

        let mut vm_env = AgentEnvironmentConfig::default();
        vm_env.target = AgentTargetKind::RemoteVm;
        assert!(vm_env.allows_turbo());
        assert!(vm_env.defaults_to_turbo());
    }

    #[test]
    fn rejects_unsafe_granted_folders() {
        let tmp = tempfile::tempdir().unwrap();
        let fake_home = tmp.path().join("home");
        let ssh_dir = fake_home.join(".ssh");
        let state_dir = fake_home.join("app/profile/atomic-agent");
        let project_dir = fake_home.join("code/my-app");
        std::fs::create_dir_all(&ssh_dir).unwrap();
        std::fs::create_dir_all(&state_dir).unwrap();
        std::fs::create_dir_all(&project_dir).unwrap();

        assert!(validate_granted_folder("/", &state_dir, None, Some(&fake_home)).is_err());
        assert!(validate_granted_folder(
            fake_home.to_str().unwrap(),
            &state_dir,
            None,
            Some(&fake_home)
        )
        .is_err());
        assert!(validate_granted_folder(
            ssh_dir.to_str().unwrap(),
            &state_dir,
            None,
            Some(&fake_home)
        )
        .is_err());
        assert!(validate_granted_folder(
            state_dir.to_str().unwrap(),
            &state_dir,
            None,
            Some(&fake_home)
        )
        .is_err());
        assert!(validate_granted_folder(
            project_dir.to_str().unwrap(),
            &state_dir,
            None,
            Some(&fake_home)
        )
        .is_ok());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn builds_strict_bwrap_args_hiding_home_and_mounting_ro_rw_folders() {
        let tmp = tempfile::tempdir().unwrap();
        let state_dir = tmp.path().join("state");
        let agent_dir = tmp.path().join("agent");
        let ro_dir = tmp.path().join("docs");
        let rw_dir = tmp.path().join("repo");
        let hooks_dir = rw_dir.join(".git/hooks");
        std::fs::create_dir_all(&state_dir).unwrap();
        std::fs::create_dir_all(&agent_dir).unwrap();
        std::fs::create_dir_all(&ro_dir).unwrap();
        std::fs::create_dir_all(&hooks_dir).unwrap();
        let bin = agent_dir.join("atomic-agent");
        std::fs::write(&bin, "#!/bin/sh\n").unwrap();

        let folders = vec![
            GrantedFolder {
                path: ro_dir.to_string_lossy().to_string(),
                access: FolderAccess::Ro,
            },
            GrantedFolder {
                path: rw_dir.to_string_lossy().to_string(),
                access: FolderAccess::Rw,
            },
        ];

        let args = build_bwrap_args(&bin, &state_dir, &folders, 45678).unwrap();
        let joined = args.join(" ");
        assert!(joined.contains("--tmpfs /home"));
        assert!(joined.contains("--die-with-parent"));
        assert!(joined.contains("--unshare-pid"));
        assert!(joined.contains("--no-parent-exit"));
        assert!(!joined.contains("--parent-pid"));
        assert!(joined.contains(&format!("--ro-bind {}", ro_dir.canonicalize().unwrap().display())));
        assert!(joined.contains(&format!("--bind {}", rw_dir.canonicalize().unwrap().display())));
        assert!(joined.contains(&format!("--ro-bind {}", hooks_dir.canonicalize().unwrap().display())));
    }

    #[test]
    fn merges_environment_capabilities_into_agent_config_preserving_llm() {
        let existing = r#"{"llm":{"activeTextProvider":"ac-ollama","providers":[{"id":"ac-ollama"}]}}"#;
        let mut env = AgentEnvironmentConfig::default();
        env.capabilities.lsp = true;
        env.guard_on_failure = "block".into();

        let merged = merge_environment_into_agent_config(Some(existing), &env).unwrap();
        let parsed: Value = serde_json::from_str(&merged).unwrap();
        assert_eq!(parsed["llm"]["activeTextProvider"], "ac-ollama");
        assert_eq!(parsed["agent"]["readScope"], "working-dir");
        assert_eq!(parsed["agent"]["approvalLevel"], 1);
        assert_eq!(parsed["agent"]["tools"]["search"], "on");
        assert_eq!(parsed["agent"]["security"]["guardOnFailure"], "block");
        assert_eq!(parsed["browser"]["connect"], "agent");
        assert_eq!(parsed["tools"]["lsp"]["enabled"], true);
        assert_eq!(parsed["http"]["approvalMode"], "writes");
        assert_eq!(parsed["http"]["urlDataGuard"], "data");
        assert_eq!(parsed["git"]["remoteSync"], true);
        assert_eq!(parsed["vision"]["enabled"], true);

        let guard = default_guard_md();
        assert!(!guard.contains("os.web.fetch"));
        assert!(guard.contains("os.http.request"));
    }
}
