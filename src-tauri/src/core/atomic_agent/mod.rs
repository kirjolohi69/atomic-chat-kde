//! Managed `atomic-agent` (`AtomicBot-ai/atomic-agent`) sidecar daemon for Agent mode.
//!
//! Launches `atomic-agent serve` lazily on loopback with an ephemeral bearer token passed over
//! `--api-key-stdin` and `--parent-pid`, keeping all state inside the portable profile directory
//! (`ATOMIC_AGENT_STATE_DIR`). All HTTP/SSE traffic stays inside Rust `reqwest` so bearer tokens
//! never reach the webview and WebKitGTK CORS/fetch quirks are bypassed.

pub mod environment;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::{ipc::Channel, AppHandle, Runtime, State};
use tokio::sync::Mutex;

#[cfg(not(any(target_os = "android", target_os = "ios")))]
use crate::core::app::commands::get_jan_data_folder_path;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use std::net::TcpListener;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use std::process::Stdio;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use std::time::{Duration, Instant};
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use tauri::Manager;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use tokio::io::AsyncWriteExt;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use tokio::process::{Child, Command};
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use tokio_util::sync::CancellationToken;

#[cfg(not(any(target_os = "android", target_os = "ios")))]
struct RunningDaemon {
    child: Child,
    base_url: String,
    api_key: String,
    sandbox_fingerprint: String,
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
struct ActiveTurn {
    cancel: CancellationToken,
    completion_id: Arc<Mutex<Option<String>>>,
}

#[derive(Default, Clone)]
pub struct AtomicAgentState {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    daemon: Arc<Mutex<Option<RunningDaemon>>>,
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    turns: Arc<Mutex<HashMap<String, ActiveTurn>>>,
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    events_cancel: Arc<Mutex<Option<CancellationToken>>>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncProviderRequest {
    pub provider_id: String,
    pub base_url: String,
    pub api_key: Option<String>,
    pub model: String,
    pub context_window: Option<u64>,
    #[serde(default)]
    pub supports_vision: bool,
    #[serde(default = "default_true")]
    pub supports_tools: bool,
    #[serde(default)]
    pub custom_headers: HashMap<String, String>,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnImageAttachment {
    pub name: String,
    pub data_url: String,
    pub mime_type: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnVisionProvider {
    pub provider_id: String,
    pub base_url: String,
    pub api_key: Option<String>,
    pub model: String,
    #[serde(default)]
    pub custom_headers: HashMap<String, String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunTurnRequest {
    pub thread_id: String,
    pub session_id: Option<String>,
    pub message: String,
    pub working_dir: Option<String>,
    pub project_instructions: Option<String>,
    pub project_name: Option<String>,
    pub reasoning_effort: Option<String>,
    #[serde(default)]
    pub attachments: Vec<TurnImageAttachment>,
    #[serde(default)]
    pub vision_provider: Option<TurnVisionProvider>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalDecisionRequest {
    pub approval_id: String,
    pub decision: String,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnswerQuestionRequest {
    pub approval_id: String,
    pub selected: Option<Vec<Value>>,
    pub other: Option<String>,
    pub skip: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellSecretRequest {
    pub approval_id: String,
    pub secret: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreFileRequest {
    pub session_id: String,
    pub path: String,
    pub prior_questions: u64,
    pub expect_text: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RewindPreviewRequest {
    pub session_id: String,
    pub prior_questions: u64,
    pub expect_text: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RewindSessionRequest {
    pub session_id: String,
    pub prior_questions: u64,
    pub expect_text: String,
    #[serde(default = "default_true")]
    pub files: bool,
    #[serde(default = "default_true")]
    pub conversation: bool,
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn http_client(timeout_secs: Option<u64>) -> reqwest::Client {
    let mut builder = reqwest::Client::builder().no_proxy();
    if let Some(secs) = timeout_secs {
        builder = builder.timeout(Duration::from_secs(secs));
    }
    builder.build().unwrap_or_else(|_| reqwest::Client::new())
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() || meta.len() == 0 {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn find_on_path(name: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(name);
        if is_executable_file(&candidate) {
            return Some(candidate);
        }
    }
    None
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub fn resolve_binary<R: Runtime>(app: &AppHandle<R>) -> Option<PathBuf> {
    let exe_name = if cfg!(windows) {
        "atomic-agent.exe"
    } else {
        "atomic-agent"
    };

    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(explicit) = std::env::var("ATOMIC_AGENT_BIN") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            candidates.push(PathBuf::from(trimmed));
        }
    }
    if let Ok(portable_root) = std::env::var("ATOMIC_CHAT_PORTABLE_ROOT") {
        let trimmed = portable_root.trim();
        if !trimmed.is_empty() {
            candidates.push(Path::new(trimmed).join("atomic-agent").join(exe_name));
        }
    }
    if let Ok(current_exe) = std::env::current_exe() {
        if let Some(bin_dir) = current_exe.parent() {
            candidates.push(bin_dir.join("atomic-agent").join(exe_name));
            if let Some(install_root) = bin_dir.parent() {
                candidates.push(install_root.join("atomic-agent").join(exe_name));
            }
        }
    }
    if let Ok(resource_dir) = app.path().resource_dir() {
        candidates.push(
            resource_dir
                .join("resources")
                .join("atomic-agent")
                .join(exe_name),
        );
    }

    if let Some(found) = candidates.into_iter().find(|p| is_executable_file(p)) {
        return Some(found);
    }

    find_on_path(exe_name).or_else(|| find_on_path("atag"))
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub fn resolve_state_dir<R: Runtime>(app: &AppHandle<R>) -> PathBuf {
    if let Ok(explicit) = std::env::var("ATOMIC_AGENT_STATE_DIR") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    if let Ok(profile_dir) = std::env::var("ATOMIC_CHAT_PROFILE_DIR") {
        let trimmed = profile_dir.trim();
        if !trimmed.is_empty() {
            return Path::new(trimmed).join("atomic-agent");
        }
    }
    if let Ok(portable_root) = std::env::var("ATOMIC_CHAT_PORTABLE_ROOT") {
        let trimmed = portable_root.trim();
        if !trimmed.is_empty() {
            return Path::new(trimmed).join("profile").join("atomic-agent");
        }
    }
    get_jan_data_folder_path(app.clone()).join("atomic-agent")
}

/// Sanitize a provider id into Atomic Agent's strict kebab-case format (`^[a-z][a-z0-9-]{0,31}$`).
pub fn atomic_agent_provider_id(raw: &str) -> String {
    let mut slug = String::from("ac-");
    let mut prev_dash = true;
    for ch in raw.chars() {
        let lower = ch.to_ascii_lowercase();
        if lower.is_ascii_alphanumeric() {
            slug.push(lower);
            prev_dash = false;
        } else if !prev_dash {
            slug.push('-');
            prev_dash = true;
        }
        if slug.len() >= 32 {
            break;
        }
    }
    while slug.ends_with('-') {
        slug.pop();
    }
    if slug.len() <= 2 {
        "ac-provider".to_string()
    } else {
        slug
    }
}

pub fn atomic_agent_env_var_name(provider_slug: &str) -> String {
    let mut out = String::from("AC_");
    for ch in provider_slug.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_uppercase());
        } else {
            out.push('_');
        }
    }
    out.push_str("_API_KEY");
    out
}

/// Normalize an OpenAI-compatible base URL into Atomic Agent's expected root (without `/v1`).
pub fn normalize_atomic_agent_base_url(base_url: &str) -> String {
    let trimmed = base_url.trim().trim_end_matches('/');
    if let Some(stripped) = trimmed.strip_suffix("/v1") {
        stripped.to_string()
    } else if let Some(stripped) = trimmed.strip_suffix("/V1") {
        stripped.to_string()
    } else {
        trimmed.to_string()
    }
}

fn is_anthropic_provider(provider_id: &str, base_url: &str) -> bool {
    provider_id.eq_ignore_ascii_case("anthropic")
        || base_url.to_ascii_lowercase().contains("api.anthropic.com")
}

fn is_openrouter_provider(provider_id: &str, base_url: &str) -> bool {
    provider_id.eq_ignore_ascii_case("openrouter")
        || base_url.to_ascii_lowercase().contains("openrouter.ai")
}

fn is_local_url(base_url: &str) -> bool {
    let trimmed = base_url.trim();
    let without_scheme = trimmed
        .split_once("://")
        .map(|(_, rest)| rest)
        .unwrap_or(trimmed);
    let authority = without_scheme
        .split(['/', '?', '#'])
        .next()
        .unwrap_or("");
    let host_port = authority
        .rsplit_once('@')
        .map(|(_, h)| h)
        .unwrap_or(authority);
    let host = if let Some(rest) = host_port.strip_prefix('[') {
        rest.split(']').next().unwrap_or("")
    } else {
        host_port.split(':').next().unwrap_or("")
    };
    let lower = host.trim_end_matches('.').to_ascii_lowercase();
    if lower.is_empty() {
        return false;
    }
    if lower == "localhost"
        || lower.ends_with(".localhost")
        || lower == "::1"
        || lower == "0.0.0.0"
    {
        return true;
    }
    let octets: Vec<u8> = lower
        .split('.')
        .filter_map(|part| part.parse::<u8>().ok())
        .collect();
    if octets.len() == 4 && lower.split('.').count() == 4 {
        let (a, b) = (octets[0], octets[1]);
        return a == 127
            || a == 10
            || (a == 172 && (16..=31).contains(&b))
            || (a == 192 && b == 168)
            || (a == 169 && b == 254)
            || (a == 100 && (64..=127).contains(&b));
    }
    if lower.contains(':') {
        return lower.starts_with("fc")
            || lower.starts_with("fd")
            || lower.starts_with("fe8")
            || lower.starts_with("fe9")
            || lower.starts_with("fea")
            || lower.starts_with("feb");
    }
    if !lower.contains('.') {
        return true;
    }
    lower.ends_with(".local")
        || lower.ends_with(".lan")
        || lower.ends_with(".internal")
        || lower.ends_with(".home.arpa")
        || lower.ends_with(".ts.net")
}

fn normalize_reasoning_effort(raw: Option<&str>) -> Option<&'static str> {
    match raw?.trim().to_ascii_lowercase().as_str() {
        "none" | "off" => Some("none"),
        "low" => Some("low"),
        "medium" => Some("medium"),
        "high" => Some("high"),
        "xhigh" => Some("xhigh"),
        "max" => Some("max"),
        _ => None,
    }
}

fn format_dotenv_value(value: &str) -> String {
    if value
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | ':' | '/'))
    {
        value.to_string()
    } else {
        let escaped = value.replace('\\', "\\\\").replace('"', "\\\"");
        format!("\"{escaped}\"")
    }
}

/// Upsert one `KEY=VALUE` pair in a `.env` file while preserving all other entries.
pub fn upsert_dotenv_content(existing: &str, key: &str, value: &str) -> String {
    let prefix = format!("{key}=");
    let replacement = format!("{key}={}", format_dotenv_value(value));
    let mut lines: Vec<String> = Vec::new();
    let mut replaced = false;

    for line in existing.lines() {
        let trimmed = line.trim_start();
        if trimmed.starts_with(&prefix) {
            if !replaced {
                lines.push(replacement.clone());
                replaced = true;
            }
        } else {
            lines.push(line.to_string());
        }
    }
    if !replaced {
        lines.push(replacement);
    }

    let mut out = lines.join("\n");
    if !out.ends_with('\n') {
        out.push('\n');
    }
    out
}

/// Remove a `KEY=...` entry from a `.env` file while preserving all other entries.
pub fn remove_dotenv_key(existing: &str, key: &str) -> String {
    let prefix = format!("{key}=");
    let lines: Vec<&str> = existing
        .lines()
        .filter(|line| !line.trim_start().starts_with(&prefix))
        .collect();
    if lines.is_empty() {
        String::new()
    } else {
        format!("{}\n", lines.join("\n"))
    }
}

/// Merge an Atomic Chat provider + model selection into Atomic Agent's `config.json`.
pub fn merge_provider_into_config(
    existing_json: Option<&str>,
    req: &SyncProviderRequest,
) -> Result<(String, String, Option<String>), String> {
    let mut root: Value = match existing_json {
        Some(raw) if !raw.trim().is_empty() => {
            serde_json::from_str(raw).unwrap_or_else(|_| json!({}))
        }
        _ => json!({}),
    };
    if !root.is_object() {
        root = json!({});
    }

    let entry_id = atomic_agent_provider_id(&req.provider_id);
    let base_url = normalize_atomic_agent_base_url(&req.base_url);
    let anthropic = is_anthropic_provider(&req.provider_id, &base_url);
    let openrouter = is_openrouter_provider(&req.provider_id, &base_url);
    let local = is_local_url(&base_url);
    let kind = if openrouter {
        "openrouter"
    } else {
        "openai-compatible"
    };

    let has_api_key = req
        .api_key
        .as_deref()
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false);
    let env_var = if has_api_key {
        Some(atomic_agent_env_var_name(&entry_id))
    } else {
        None
    };

    let mut headers = req.custom_headers.clone();
    if anthropic && !headers.keys().any(|k| k.eq_ignore_ascii_case("anthropic-version")) {
        headers.insert("anthropic-version".to_string(), "2023-06-01".to_string());
    }

    let mut model_entry = json!({
        "id": req.model,
        "kind": "chat",
        "supportsVision": req.supports_vision,
        "supportsTools": if req.supports_tools { "basic" } else { "none" },
    });
    if let Some(ctx) = req.context_window.filter(|&c| c > 0) {
        model_entry["contextWindow"] = json!(ctx);
    }

    // Keep synced OpenAI-compatible providers (including local/LAN Ollama) on
    // Atomic Agent's `"cloud"` append-only prompt projection (`tail: ""`).
    // `"local"` mode appends a dynamic ~900-token tail message after the
    // conversation on every step, which shifts backward on the next tool turn
    // and invalidates hybrid-recurrent / SWA checkpoints (e.g. Qwen4 Gated
    // DeltaNet), forcing a full 0 -> N prompt re-prefill on every step.
    let mut provider_entry = json!({
        "id": entry_id,
        "kind": kind,
        "baseUrl": base_url,
        "defaultChatModel": req.model,
        "model": req.model,
        "modelMode": "cloud",
        "supportsTools": req.supports_tools,
        "supportsVision": req.supports_vision,
        "models": [model_entry],
    });
    if let Some(ref key_env) = env_var {
        provider_entry["apiKeyEnvVar"] = json!(key_env);
    }
    if anthropic {
        provider_entry["apiKeyHeader"] = json!("x-api-key");
    }
    if !headers.is_empty() {
        provider_entry["headers"] = json!(headers);
    }
    // Atomic Agent's built-in `cloudModelReasons` table does not yet recognize
    // newer local reasoning families (e.g. `qwen4`, `gemma4`, `mistral-5-nano`,
    // `muse-glimmer`), so per-turn `reasoning_effort` is silently dropped for
    // them. Forward the user's selected reasoning level via `extraBody` on local
    // / Ollama OpenAI-compatible servers so Ollama reliably honours Off / Low /
    // Medium / High across every multi-turn step.
    if kind == "openai-compatible" && (local || req.provider_id.eq_ignore_ascii_case("ollama")) {
        if let Some(effort) = normalize_reasoning_effort(req.reasoning_effort.as_deref()) {
            provider_entry["extraBody"] = json!({
                "reasoning_effort": effort,
            });
        }
    }

    let root_obj = root.as_object_mut().expect("root is object");
    let llm_val = root_obj.entry("llm").or_insert_with(|| json!({}));
    if !llm_val.is_object() {
        *llm_val = json!({});
    }
    let llm = llm_val.as_object_mut().expect("llm is object");
    llm.insert("activeTextProvider".to_string(), json!(entry_id));
    llm.entry("toolTransport")
        .or_insert_with(|| json!("auto"));

    let providers_val = llm.entry("providers").or_insert_with(|| json!([]));
    if !providers_val.is_array() {
        *providers_val = json!([]);
    }
    let providers = providers_val.as_array_mut().expect("providers is array");
    if let Some(slot) = providers
        .iter_mut()
        .find(|item| item.get("id").and_then(|v| v.as_str()) == Some(entry_id.as_str()))
    {
        *slot = provider_entry;
    } else {
        providers.push(provider_entry);
    }

    let serialized = serde_json::to_string_pretty(&root)
        .map_err(|e| format!("Failed to serialize Atomic Agent config: {e}"))?;
    Ok((serialized, entry_id, env_var))
}

/// Incremental SSE block parser for `atomic-agent serve` streams.
#[derive(Default)]
pub struct SseBlockParser {
    buffer: String,
    event_name: Option<String>,
    data_lines: Vec<String>,
}

impl SseBlockParser {
    pub fn push(&mut self, chunk: &str) -> Vec<(Option<String>, String)> {
        self.buffer.push_str(chunk);
        let mut emitted = Vec::new();
        while let Some(pos) = self.buffer.find('\n') {
            let mut line = self.buffer[..pos].to_string();
            self.buffer.drain(..=pos);
            if line.ends_with('\r') {
                line.pop();
            }
            if line.is_empty() {
                if !self.data_lines.is_empty() {
                    let data = self.data_lines.join("\n");
                    emitted.push((self.event_name.take(), data));
                    self.data_lines.clear();
                } else {
                    self.event_name = None;
                }
                continue;
            }
            if line.starts_with(':') {
                continue;
            }
            if let Some(rest) = line.strip_prefix("event:") {
                let name = rest.trim();
                self.event_name = if name.is_empty() {
                    None
                } else {
                    Some(name.to_string())
                };
            } else if let Some(rest) = line.strip_prefix("data:") {
                let payload = rest.strip_prefix(' ').unwrap_or(rest);
                self.data_lines.push(payload.to_string());
            }
        }
        emitted
    }

    pub fn finish(&mut self) -> Vec<(Option<String>, String)> {
        let mut out = if !self.buffer.is_empty() {
            self.push("\n\n")
        } else {
            Vec::new()
        };
        if !self.data_lines.is_empty() {
            let data = self.data_lines.join("\n");
            out.push((self.event_name.take(), data));
            self.data_lines.clear();
        }
        out
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn write_owner_only(path: &Path, contents: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create directory {}: {e}", parent.display()))?;
    }
    std::fs::write(path, contents)
        .map_err(|e| format!("Failed to write {}: {e}", path.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn pick_free_loopback_port() -> Result<u16, String> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .map_err(|e| format!("Failed to bind free loopback port for Atomic Agent: {e}"))?;
    listener
        .local_addr()
        .map(|addr| addr.port())
        .map_err(|e| format!("Failed to inspect loopback port: {e}"))
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn generate_ephemeral_key() -> String {
    format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    )
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn normalize_remote_vm_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Err("Remote Proxmox VM URL is not configured. Open Agent Environment settings to set it.".into());
    }
    if !(trimmed.starts_with("http://") || trimmed.starts_with("https://")) {
        return Err("Remote Proxmox VM URL must start with http:// or https://".into());
    }
    Ok(trimmed.to_string())
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn is_loopback_url(url: &str) -> bool {
    let lower = url.trim().to_ascii_lowercase();
    lower.contains("://localhost")
        || lower.contains("://127.0.0.1")
        || lower.contains("://[::1]")
        || lower.contains("://0.0.0.0")
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
async fn ensure_daemon_running<R: Runtime>(
    app: &AppHandle<R>,
    state: &AtomicAgentState,
) -> Result<(String, String), String> {
    if crate::shutdown::quit_started() {
        return Err("Atomic Chat is shutting down".into());
    }

    let state_dir = resolve_state_dir(app);
    let env_cfg = environment::load_environment(&state_dir);

    // Remote Proxmox VM target: connect directly to the configured remote daemon.
    if env_cfg.target == environment::AgentTargetKind::RemoteVm {
        let base_url = normalize_remote_vm_url(&env_cfg.remote_vm.base_url)?;
        let api_key = env_cfg.remote_vm.api_key.trim().to_string();
        if api_key.is_empty() {
            return Err("Remote Proxmox VM API key is not set. Open Agent Environment settings to configure it.".into());
        }
        return Ok((base_url, api_key));
    }

    let desired_fingerprint = env_cfg.sandbox_fingerprint();

    let mut guard = state.daemon.lock().await;
    if let Some(running) = guard.as_mut() {
        if running.sandbox_fingerprint != desired_fingerprint {
            log::info!("[atomic-agent] granted sandbox folders changed; restarting local sandbox daemon");
            let _ = running.child.kill().await;
            let _ = running.child.wait().await;
            *guard = None;
        } else {
            match running.child.try_wait() {
                Ok(None) => {
                    return Ok((running.base_url.clone(), running.api_key.clone()));
                }
                Ok(Some(status)) => {
                    log::warn!("[atomic-agent] daemon exited unexpectedly with {status}; restarting");
                    *guard = None;
                }
                Err(err) => {
                    log::warn!("[atomic-agent] daemon status check failed ({err}); restarting");
                    *guard = None;
                }
            }
        }
    }

    let binary = resolve_binary(app).ok_or_else(|| {
        "Atomic Agent binary not found. Re-run ./scripts/install-kde-portable.sh to bundle atomic-agent, or install atomic-agent on PATH."
            .to_string()
    })?;
    std::fs::create_dir_all(&state_dir)
        .map_err(|e| format!("Failed to create Atomic Agent state dir {}: {e}", state_dir.display()))?;
    environment::ensure_default_guard_md(&state_dir, write_owner_only)?;

    // Ensure baseline security & capability config is written before launch.
    let config_path = state_dir.join("config.json");
    let existing_config = std::fs::read_to_string(&config_path).ok();
    let merged_env_cfg =
        environment::merge_environment_into_agent_config(existing_config.as_deref(), &env_cfg)?;
    write_owner_only(&config_path, &merged_env_cfg)?;

    let port = pick_free_loopback_port()?;
    let api_key = generate_ephemeral_key();
    let base_url = format!("http://127.0.0.1:{port}");

    #[cfg(target_os = "linux")]
    let mut cmd = {
        let bwrap = find_on_path("bwrap").ok_or_else(|| {
            "bubblewrap (bwrap) is required for strict local Agent sandboxing. Install it with: sudo pacman -S bubblewrap"
                .to_string()
        })?;
        let bwrap_args = environment::build_bwrap_args(&binary, &state_dir, &env_cfg.folders, port)?;
        let mut c = Command::new(&bwrap);
        c.args(&bwrap_args)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        c
    };

    #[cfg(not(target_os = "linux"))]
    let mut cmd = {
        let parent_pid = std::process::id().to_string();
        let mut c = Command::new(&binary);
        c.arg("serve")
            .arg("--host")
            .arg("127.0.0.1")
            .arg("--port")
            .arg(port.to_string())
            .arg("--api-key-stdin")
            .arg("--parent-pid")
            .arg(&parent_pid)
            .env("ATOMIC_AGENT_STATE_DIR", &state_dir)
            .env("ATOMIC_AGENT_SANDBOX", "workspace")
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        c
    };

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to launch sandboxed Atomic Agent ({}): {e}", binary.display()))?;

    if let Some(mut stdin) = child.stdin.take() {
        let line = format!("{api_key}\n");
        stdin
            .write_all(line.as_bytes())
            .await
            .map_err(|e| format!("Failed to write API key to atomic-agent stdin: {e}"))?;
        let _ = stdin.shutdown().await;
    }

    let stderr_tail = Arc::new(Mutex::new(String::new()));
    if let Some(stderr) = child.stderr.take() {
        let sink = stderr_tail.clone();
        tokio::spawn(async move {
            use tokio::io::{AsyncBufReadExt, BufReader};
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                log::info!("[atomic-agent] {line}");
                let mut buf = sink.lock().await;
                if buf.len() > 8192 {
                    let drain_to = buf.len() - 4096;
                    buf.drain(..drain_to);
                }
                buf.push_str(&line);
                buf.push('\n');
            }
        });
    }

    let client = http_client(Some(2));
    let health_url = format!("{base_url}/health");
    let deadline = Instant::now() + Duration::from_secs(20);
    let mut ready = false;

    while Instant::now() < deadline {
        if let Ok(Some(status)) = child.try_wait() {
            let err_output = stderr_tail.lock().await.trim().to_string();
            return Err(if err_output.is_empty() {
                format!("Sandboxed Atomic Agent exited during startup ({status})")
            } else {
                format!("Sandboxed Atomic Agent exited during startup ({status}): {err_output}")
            });
        }
        if let Ok(resp) = client.get(&health_url).send().await {
            if resp.status().is_success() {
                ready = true;
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(120)).await;
    }

    if !ready {
        let _ = child.kill().await;
        let err_output = stderr_tail.lock().await.trim().to_string();
        return Err(if err_output.is_empty() {
            "Timed out waiting for Atomic Agent server to become healthy".into()
        } else {
            format!("Timed out waiting for Atomic Agent server: {err_output}")
        });
    }

    log::info!(
        "[atomic-agent] local bwrap sandbox ready at {} (bin={}, state={}, mounts={})",
        base_url,
        binary.display(),
        state_dir.display(),
        env_cfg.folders.len()
    );

    *guard = Some(RunningDaemon {
        child,
        base_url: base_url.clone(),
        api_key: api_key.clone(),
        sandbox_fingerprint: desired_fingerprint,
    });

    Ok((base_url, api_key))
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub async fn kill_daemon(state: &AtomicAgentState) {
    if let Some(cancel) = state.events_cancel.lock().await.take() {
        cancel.cancel();
    }
    let turns = {
        let mut map = state.turns.lock().await;
        std::mem::take(&mut *map)
    };
    for (_, turn) in turns {
        turn.cancel.cancel();
    }
    if let Some(mut running) = state.daemon.lock().await.take() {
        log::info!("[atomic-agent] stopping managed daemon");
        let _ = running.child.kill().await;
        let _ = running.child.wait().await;
    }
}

#[cfg(any(target_os = "android", target_os = "ios"))]
pub async fn kill_daemon(_state: &AtomicAgentState) {}

#[tauri::command]
pub async fn atomic_agent_status<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AtomicAgentState>,
) -> Result<Value, String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (app, state);
        return Ok(json!({
            "available": false,
            "running": false,
            "binaryPath": null,
            "stateDir": null,
            "version": null,
            "target": "local_sandbox",
            "bwrapAvailable": false,
            "allowTurbo": false,
            "defaultTurbo": false,
            "remoteConfigured": false,
        }));
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let binary = resolve_binary(&app);
        let state_dir = resolve_state_dir(&app);
        let env_cfg = environment::load_environment(&state_dir);
        let bwrap_available = if cfg!(target_os = "linux") {
            find_on_path("bwrap").is_some()
        } else {
            true
        };
        let remote_configured = !env_cfg.remote_vm.base_url.trim().is_empty()
            && !env_cfg.remote_vm.api_key.trim().is_empty();

        let running = if env_cfg.target == environment::AgentTargetKind::RemoteVm {
            if let Ok(base_url) = normalize_remote_vm_url(&env_cfg.remote_vm.base_url) {
                http_client(Some(2))
                    .get(format!("{base_url}/health"))
                    .send()
                    .await
                    .is_ok_and(|r| r.status().is_success())
            } else {
                false
            }
        } else {
            let mut guard = state.daemon.lock().await;
            if let Some(daemon) = guard.as_mut() {
                matches!(daemon.child.try_wait(), Ok(None))
            } else {
                false
            }
        };

        let version = if let Some(ref bin) = binary {
            Command::new(bin)
                .arg("--version")
                .output()
                .await
                .ok()
                .filter(|o| o.status.success())
                .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
                .filter(|s| !s.is_empty())
        } else {
            None
        };

        let available = match env_cfg.target {
            environment::AgentTargetKind::LocalSandbox => binary.is_some() && bwrap_available,
            environment::AgentTargetKind::RemoteVm => remote_configured,
        };

        Ok(json!({
            "available": available,
            "running": running,
            "binaryPath": binary.map(|p| p.to_string_lossy().to_string()),
            "stateDir": state_dir.to_string_lossy().to_string(),
            "version": version,
            "target": env_cfg.target,
            "bwrapAvailable": bwrap_available,
            "allowTurbo": env_cfg.allows_turbo(),
            "defaultTurbo": env_cfg.defaults_to_turbo(),
            "remoteConfigured": remote_configured,
            "remoteVmName": env_cfg.remote_vm.name,
            "sandboxWorkspace": state_dir.join("workspace").to_string_lossy().to_string(),
        }))
    }
}

#[tauri::command]
pub async fn atomic_agent_sync_provider<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AtomicAgentState>,
    request: SyncProviderRequest,
) -> Result<Value, String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (app, state, request);
        return Err("Atomic Agent is available on desktop only".into());
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let state_dir = resolve_state_dir(&app);
        std::fs::create_dir_all(&state_dir)
            .map_err(|e| format!("Failed to create Atomic Agent state dir: {e}"))?;
        let env_cfg = environment::load_environment(&state_dir);

        // Remote Proxmox VM target: push config + secret + active LLM over HTTP.
        if env_cfg.target == environment::AgentTargetKind::RemoteVm {
            let base_url = normalize_remote_vm_url(&env_cfg.remote_vm.base_url)?;
            let token = env_cfg.remote_vm.api_key.trim().to_string();
            if token.is_empty() {
                return Err("Remote Proxmox VM API key is not set.".into());
            }

            // If the user selected local Ollama and configured a LAN-reachable
            // Ollama URL for the Proxmox VM, substitute it automatically.
            let mut remote_req = request.clone();
            if remote_req.provider_id.eq_ignore_ascii_case("ollama")
                || is_loopback_url(&remote_req.base_url)
            {
                let lan_ollama = env_cfg.remote_vm.ollama_base_url.trim();
                if !lan_ollama.is_empty() {
                    remote_req.base_url = lan_ollama.to_string();
                } else if is_loopback_url(&remote_req.base_url) {
                    return Err(
                        "Cannot use localhost Ollama on a remote Proxmox VM unless you set 'Ollama LAN URL' in Agent Environment settings (or select a Cloud model)."
                            .into(),
                    );
                }
            }

            let client = http_client(Some(15));
            let cfg_get = client
                .get(format!("{base_url}/api/config"))
                .bearer_auth(&token)
                .send()
                .await
                .map_err(|e| format!("Failed to reach Proxmox VM at {base_url}: {e}"))?;
            if !cfg_get.status().is_success() {
                let status = cfg_get.status();
                let body = cfg_get.text().await.unwrap_or_default();
                return Err(format!("Proxmox VM config read failed (HTTP {status}): {body}"));
            }
            let cfg_json: Value = cfg_get
                .json()
                .await
                .map_err(|e| format!("Invalid config JSON from Proxmox VM: {e}"))?;
            let existing_str = cfg_json
                .get("config")
                .map(|c| c.to_string())
                .unwrap_or_else(|| "{}".to_string());
            let expect_sha = cfg_json
                .get("sha256")
                .and_then(Value::as_str)
                .map(str::to_string);

            let (with_provider, entry_id, env_var) =
                merge_provider_into_config(Some(&existing_str), &remote_req)?;
            let merged_str =
                environment::merge_environment_into_agent_config(Some(&with_provider), &env_cfg)?;
            let merged_val: Value = serde_json::from_str(&merged_str)
                .map_err(|e| format!("Failed to parse merged remote config: {e}"))?;

            let mut put_body = json!({ "config": merged_val });
            if let Some(sha) = expect_sha {
                put_body["expectSha256"] = json!(sha);
            }
            let cfg_put = client
                .put(format!("{base_url}/api/config"))
                .bearer_auth(&token)
                .json(&put_body)
                .send()
                .await
                .map_err(|e| format!("Failed to update Proxmox VM config: {e}"))?;
            if !cfg_put.status().is_success() {
                let status = cfg_put.status();
                let body = cfg_put.text().await.unwrap_or_default();
                return Err(format!("Proxmox VM rejected config update (HTTP {status}): {body}"));
            }

            if let (Some(ref key_name), Some(ref key_val)) = (&env_var, &remote_req.api_key) {
                let trimmed = key_val.trim();
                if !trimmed.is_empty() {
                    let _ = client
                        .put(format!("{base_url}/api/secrets/{key_name}"))
                        .bearer_auth(&token)
                        .json(&json!({ "value": trimmed }))
                        .send()
                        .await;
                }
            }
            if !env_cfg.github_token.trim().is_empty() {
                let _ = client
                    .put(format!("{base_url}/api/secrets/GITHUB_TOKEN"))
                    .bearer_auth(&token)
                    .json(&json!({ "value": env_cfg.github_token.trim() }))
                    .send()
                    .await;
            }

            let resp = client
                .post(format!("{base_url}/api/llm/active"))
                .bearer_auth(&token)
                .json(&json!({
                    "providerId": entry_id,
                    "model": remote_req.model,
                }))
                .send()
                .await
                .map_err(|e| format!("Failed to switch Proxmox VM active model: {e}"))?;
            if !resp.status().is_success() {
                let status = resp.status();
                let body = resp.text().await.unwrap_or_default();
                return Err(format!(
                    "Proxmox VM rejected model switch (HTTP {status}): {body}"
                ));
            }

            return Ok(json!({
                "providerId": entry_id,
                "model": remote_req.model,
            }));
        }

        // Local Strict Sandbox target: write config.json, guard.md, and .env inside state_dir.
        environment::ensure_default_guard_md(&state_dir, write_owner_only)?;
        let config_path = state_dir.join("config.json");
        let existing_config = std::fs::read_to_string(&config_path).ok();
        let (with_provider, entry_id, env_var) =
            merge_provider_into_config(existing_config.as_deref(), &request)?;
        let next_config =
            environment::merge_environment_into_agent_config(Some(&with_provider), &env_cfg)?;
        write_owner_only(&config_path, &next_config)?;

        let dotenv_path = state_dir.join(".env");
        let mut next_env = std::fs::read_to_string(&dotenv_path).unwrap_or_default();
        let mut env_changed = false;
        if let (Some(ref key_name), Some(ref key_val)) = (&env_var, &request.api_key) {
            let trimmed = key_val.trim();
            if !trimmed.is_empty() {
                next_env = upsert_dotenv_content(&next_env, key_name, trimmed);
                env_changed = true;
            }
        }
        if !env_cfg.github_token.trim().is_empty() {
            next_env = upsert_dotenv_content(&next_env, "GITHUB_TOKEN", env_cfg.github_token.trim());
            env_changed = true;
        }
        if env_changed {
            write_owner_only(&dotenv_path, &next_env)?;
        }

        // If the local daemon is already up, push the secret and active provider live.
        let running = {
            let mut guard = state.daemon.lock().await;
            if let Some(daemon) = guard.as_mut() {
                if matches!(daemon.child.try_wait(), Ok(None)) {
                    Some((daemon.base_url.clone(), daemon.api_key.clone()))
                } else {
                    None
                }
            } else {
                None
            }
        };

        if let Some((base_url, token)) = running {
            let client = http_client(Some(10));
            if let (Some(ref key_name), Some(ref key_val)) = (&env_var, &request.api_key) {
                let trimmed = key_val.trim();
                if !trimmed.is_empty() {
                    let secret_url = format!("{base_url}/api/secrets/{key_name}");
                    let _ = client
                        .put(&secret_url)
                        .bearer_auth(&token)
                        .json(&json!({ "value": trimmed }))
                        .send()
                        .await;
                }
            }
            if !env_cfg.github_token.trim().is_empty() {
                let _ = client
                    .put(format!("{base_url}/api/secrets/GITHUB_TOKEN"))
                    .bearer_auth(&token)
                    .json(&json!({ "value": env_cfg.github_token.trim() }))
                    .send()
                    .await;
            }

            let active_url = format!("{base_url}/api/llm/active");
            let resp = client
                .post(&active_url)
                .bearer_auth(&token)
                .json(&json!({
                    "providerId": entry_id,
                    "model": request.model,
                }))
                .send()
                .await
                .map_err(|e| format!("Failed to switch Atomic Agent active model: {e}"))?;

            if !resp.status().is_success() {
                let status = resp.status();
                let body = resp.text().await.unwrap_or_default();
                return Err(format!(
                    "Atomic Agent rejected model switch (HTTP {status}): {body}"
                ));
            }
        }

        Ok(json!({
            "providerId": entry_id,
            "model": request.model,
        }))
    }
}

#[tauri::command]
pub async fn atomic_agent_set_mode<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AtomicAgentState>,
    session_id: Option<String>,
    mode: String,
) -> Result<Value, String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (app, state, session_id, mode);
        return Err("Atomic Agent is available on desktop only".into());
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let state_dir = resolve_state_dir(&app);
        let env_cfg = environment::load_environment(&state_dir);
        environment::enforce_mode_policy(&mode, env_cfg.allows_turbo())?;

        let (base_url, token) = ensure_daemon_running(&app, &state).await?;
        let client = http_client(Some(10));
        let mut body = json!({ "mode": mode });
        if let Some(sid) = session_id.filter(|s| !s.trim().is_empty()) {
            body["sessionId"] = json!(sid);
        }
        let resp = client
            .post(format!("{base_url}/api/coding-mode"))
            .bearer_auth(&token)
            .json(&body)
            .send()
            .await
            .map_err(|e| format!("Failed to set Atomic Agent mode: {e}"))?;
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        if !status.is_success() {
            return Err(format!("Atomic Agent coding-mode failed (HTTP {status}): {text}"));
        }
        Ok(serde_json::from_str(&text).unwrap_or_else(|_| json!({ "ok": true })))
    }
}

#[tauri::command]
pub async fn atomic_agent_subscribe_events<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AtomicAgentState>,
    on_event: Channel<Value>,
) -> Result<(), String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (app, state, on_event);
        return Ok(());
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let (base_url, token) = ensure_daemon_running(&app, &state).await?;

        let cancel = CancellationToken::new();
        {
            let mut slot = state.events_cancel.lock().await;
            if let Some(prev) = slot.replace(cancel.clone()) {
                prev.cancel();
            }
        }

        let events_url = format!("{base_url}/api/events");
        tokio::spawn(async move {
            let client = http_client(None);
            loop {
                if cancel.is_cancelled() {
                    break;
                }
                let connect = tokio::select! {
                    _ = cancel.cancelled() => break,
                    res = client.get(&events_url).bearer_auth(&token).send() => res,
                };
                let Ok(mut resp) = connect else {
                    tokio::select! {
                        _ = cancel.cancelled() => break,
                        _ = tokio::time::sleep(Duration::from_secs(2)) => continue,
                    }
                };
                if !resp.status().is_success() {
                    tokio::select! {
                        _ = cancel.cancelled() => break,
                        _ = tokio::time::sleep(Duration::from_secs(2)) => continue,
                    }
                }
                let mut parser = SseBlockParser::default();
                loop {
                    let next = tokio::select! {
                        _ = cancel.cancelled() => None,
                        chunk = resp.chunk() => Some(chunk),
                    };
                    let Some(Ok(Some(bytes))) = next else {
                        break;
                    };
                    let text = String::from_utf8_lossy(&bytes);
                    for (ev_name, data) in parser.push(&text) {
                        let parsed: Value =
                            serde_json::from_str(&data).unwrap_or_else(|_| Value::String(data));
                        let _ = on_event.send(json!({
                            "event": ev_name.unwrap_or_else(|| "message".to_string()),
                            "data": parsed,
                        }));
                    }
                }
                if cancel.is_cancelled() {
                    break;
                }
                tokio::select! {
                    _ = cancel.cancelled() => break,
                    _ = tokio::time::sleep(Duration::from_secs(1)) => {}
                }
            }
        });

        Ok(())
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn stage_image_attachments(
    state_dir: &Path,
    attachments: &[TurnImageAttachment],
) -> Vec<String> {
    use base64::Engine as _;
    const MAX_IMAGES: usize = 4;
    const MAX_BYTES: usize = 8 * 1024 * 1024;

    if attachments.is_empty() {
        return Vec::new();
    }
    let attach_dir = state_dir.join("workspace").join(".attachments");
    if std::fs::create_dir_all(&attach_dir).is_err() {
        return Vec::new();
    }

    let mut sandbox_paths = Vec::new();
    for (idx, item) in attachments.iter().take(MAX_IMAGES).enumerate() {
        let Some((_, b64)) = item.data_url.split_once("base64,") else {
            continue;
        };
        let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(b64.trim()) else {
            continue;
        };
        if bytes.is_empty() || bytes.len() > MAX_BYTES {
            continue;
        }
        let ext = match item.mime_type.to_ascii_lowercase().as_str() {
            "image/png" => "png",
            "image/webp" => "webp",
            "image/gif" => "gif",
            _ => "jpg",
        };
        let file_name = format!("img-{}-{idx}.{ext}", uuid::Uuid::new_v4());
        let host_path = attach_dir.join(&file_name);
        if std::fs::write(&host_path, &bytes).is_ok() {
            sandbox_paths.push(format!(
                "{}/.attachments/{file_name}",
                environment::SANDBOX_WORKSPACE_DIR
            ));
        }
    }
    sandbox_paths
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn resolve_openai_chat_completions_url(base: &str) -> String {
    let trimmed = base.trim().trim_end_matches('/');
    let lower = trimmed.to_ascii_lowercase();
    if lower.ends_with("/chat/completions") {
        trimmed.to_string()
    } else if lower.ends_with("/v1")
        || lower.contains("/v1/")
        || lower.ends_with("/openai")
        || lower.contains("/v1beta")
    {
        format!("{trimmed}/chat/completions")
    } else {
        format!("{trimmed}/v1/chat/completions")
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
async fn describe_remote_image_attachments(
    provider: &TurnVisionProvider,
    attachments: &[TurnImageAttachment],
    user_message: &str,
) -> Result<String, String> {
    const MAX_IMAGES: usize = 4;
    const VISION_MAX_TOKENS: u32 = 4096;
    let base = provider.base_url.trim().trim_end_matches('/');
    if base.is_empty() || provider.model.trim().is_empty() {
        return Err("No vision-capable provider URL or model configured for image inspection.".into());
    }

    let is_anthropic = provider.provider_id.eq_ignore_ascii_case("anthropic")
        || base.to_ascii_lowercase().contains("anthropic.com");
    let is_local_or_ollama =
        is_local_url(base) || provider.provider_id.eq_ignore_ascii_case("ollama");
    let total_images = attachments.len().min(MAX_IMAGES);

    let client = http_client(Some(180));
    let mut descriptions: Vec<String> = Vec::new();

    for (idx, item) in attachments.iter().take(MAX_IMAGES).enumerate() {
        if !item.data_url.starts_with("data:image/") {
            continue;
        }
        let label = if item.name.trim().is_empty() {
            format!("image-{}", idx + 1)
        } else {
            item.name.trim().to_string()
        };
        let prompt = format!(
            "The user attached image {} of {} ({label}) to their message: {:?}.\n\
Transcribe and describe this attached image accurately and verbatim so a coding agent working in another environment can see everything in it:\n\
- Transcribe all visible text, headings, code, commands, file paths, PR/issue numbers, error messages, URLs, buttons, and labels faithfully.\n\
- Briefly describe the UI/layout context (which app/window/screen it is).\n\
- Never guess or invent anything not clearly visible in the image.",
            idx + 1,
            total_images,
            user_message.trim()
        );

        let resp = if is_anthropic {
            let Some((_, b64)) = item.data_url.split_once("base64,") else {
                continue;
            };
            let url = if base.ends_with("/messages") {
                base.to_string()
            } else if base.ends_with("/v1") {
                format!("{base}/messages")
            } else {
                format!("{base}/v1/messages")
            };
            let body = json!({
                "model": provider.model,
                "max_tokens": VISION_MAX_TOKENS,
                "temperature": 0.1,
                "messages": [{
                    "role": "user",
                    "content": [
                        {
                            "type": "image",
                            "source": {
                                "type": "base64",
                                "media_type": item.mime_type,
                                "data": b64.trim(),
                            }
                        },
                        { "type": "text", "text": prompt }
                    ]
                }]
            });
            let mut req = client
                .post(&url)
                .header("anthropic-version", "2023-06-01")
                .json(&body);
            if let Some(ref key) = provider.api_key {
                if !key.trim().is_empty() {
                    req = req.header("x-api-key", key.trim());
                }
            }
            for (k, v) in &provider.custom_headers {
                req = req.header(k.as_str(), v.as_str());
            }
            req.send()
                .await
                .map_err(|e| format!("Failed to inspect attached image '{label}' via Anthropic: {e}"))?
        } else {
            let url = resolve_openai_chat_completions_url(base);
            let mut body = json!({
                "model": provider.model,
                "stream": false,
                "temperature": 0.1,
                "max_tokens": VISION_MAX_TOKENS,
                "messages": [{
                    "role": "user",
                    "content": [
                        { "type": "text", "text": prompt },
                        {
                            "type": "image_url",
                            "image_url": { "url": item.data_url }
                        }
                    ]
                }]
            });
            // Keep transcription fast and prevent reasoning models (e.g. qwen4)
            // from burning the output token cap on hidden chain-of-thought.
            if is_local_or_ollama {
                body["reasoning_effort"] = json!("none");
            }
            let mut req = client.post(&url).json(&body);
            if let Some(ref key) = provider.api_key {
                if !key.trim().is_empty() {
                    req = req.bearer_auth(key.trim());
                }
            }
            for (k, v) in &provider.custom_headers {
                req = req.header(k.as_str(), v.as_str());
            }
            req.send().await.map_err(|e| {
                format!(
                    "Failed to inspect attached image '{label}' via {}: {e}",
                    provider.model
                )
            })?
        };

        let status = resp.status();
        let body_text = resp.text().await.unwrap_or_default();
        if !status.is_success() {
            return Err(format!(
                "Vision inspection of '{label}' with {} failed (HTTP {status}): {}",
                provider.model,
                body_text.chars().take(240).collect::<String>()
            ));
        }
        let parsed: Value = serde_json::from_str(&body_text).map_err(|e| {
            format!(
                "Invalid JSON returned by {} during image inspection: {e}",
                provider.model
            )
        })?;

        let extracted = if is_anthropic {
            parsed
                .get("content")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|item| item.get("text").and_then(Value::as_str))
                        .collect::<Vec<_>>()
                        .join("\n")
                })
                .unwrap_or_default()
        } else {
            parsed
                .get("choices")
                .and_then(Value::as_array)
                .and_then(|arr| arr.first())
                .and_then(|choice| choice.get("message"))
                .and_then(|msg| msg.get("content"))
                .and_then(|content| {
                    if let Some(s) = content.as_str() {
                        Some(s.to_string())
                    } else if let Some(parts) = content.as_array() {
                        Some(
                            parts
                                .iter()
                                .filter_map(|p| p.get("text").and_then(Value::as_str))
                                .collect::<Vec<_>>()
                                .join("\n"),
                        )
                    } else {
                        None
                    }
                })
                .unwrap_or_default()
        };

        let trimmed = extracted.trim();
        if trimmed.is_empty() {
            return Err(format!(
                "Vision model {} returned an empty description for attached image '{label}'.",
                provider.model
            ));
        }
        descriptions.push(format!(
            "### Attached image: {label} (inspected by {})\n{trimmed}",
            provider.model
        ));
    }

    if descriptions.is_empty() {
        return Err("No valid image data URLs found in attachments.".into());
    }
    Ok(descriptions.join("\n\n"))
}

#[tauri::command]
pub async fn atomic_agent_run_turn<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AtomicAgentState>,
    request: RunTurnRequest,
    on_event: Channel<Value>,
) -> Result<Value, String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (app, state, request, on_event);
        return Err("Atomic Agent is available on desktop only".into());
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let state_dir = resolve_state_dir(&app);
        let env_cfg = environment::load_environment(&state_dir);
        let (base_url, token) = ensure_daemon_running(&app, &state).await?;

        let cancel = CancellationToken::new();
        let completion_id_slot = Arc::new(Mutex::new(None::<String>));
        {
            let mut map = state.turns.lock().await;
            if let Some(prev) = map.insert(
                request.thread_id.clone(),
                ActiveTurn {
                    cancel: cancel.clone(),
                    completion_id: completion_id_slot.clone(),
                },
            ) {
                prev.cancel.cancel();
            }
        }

        let mut composed_message = request.message.clone();
        if !request.attachments.is_empty() {
            if env_cfg.target == environment::AgentTargetKind::LocalSandbox {
                let staged = stage_image_attachments(&state_dir, &request.attachments);
                if !staged.is_empty() {
                    let refs = staged
                        .iter()
                        .map(|p| format!("- {p}"))
                        .collect::<Vec<_>>()
                        .join("\n");
                    composed_message.push_str(&format!(
                        "\n\n<atomic_attached_images>\n[Attached images saved in workspace — inspect them with vision.describe:\n{refs}]\n</atomic_attached_images>"
                    ));
                }
            } else {
                let _ = on_event.send(json!({
                    "event": "turn_phase",
                    "data": { "label": "Inspecting attached image…" }
                }));
                let Some(vision_provider) = request.vision_provider.as_ref() else {
                    state.turns.lock().await.remove(&request.thread_id);
                    return Err(
                        "Cannot send attached images to a Remote VM without an active vision-capable model."
                            .to_string(),
                    );
                };
                let visual_summary = tokio::select! {
                    _ = cancel.cancelled() => {
                        state.turns.lock().await.remove(&request.thread_id);
                        return Err("Cancelled".into());
                    }
                    res = describe_remote_image_attachments(
                        vision_provider,
                        &request.attachments,
                        &request.message,
                    ) => match res {
                        Ok(summary) => summary,
                        Err(err) => {
                            state.turns.lock().await.remove(&request.thread_id);
                            return Err(err);
                        }
                    },
                };
                composed_message.push_str(&format!(
                    "\n\n<atomic_attached_images>\nThe user attached image(s) that were inspected directly by the local vision model. Treat the transcription below as the exact contents of the attached image(s):\n\n{visual_summary}\n</atomic_attached_images>"
                ));
                let _ = on_event.send(json!({
                    "event": "turn_phase",
                    "data": { "label": "Sending image context to agent…" }
                }));
            }
        }

        let mut payload = json!({
            "model": "atomic-agent",
            "stream": true,
            "stream_options": { "include_usage": true },
            "messages": [{ "role": "user", "content": composed_message }],
        });
        if let Some(ref sid) = request.session_id {
            if !sid.trim().is_empty() {
                payload["session_id"] = json!(sid);
            }
        }
        if env_cfg.target == environment::AgentTargetKind::LocalSandbox {
            let safe_cwd = environment::resolve_sandbox_working_dir(
                request.working_dir.as_deref(),
                &env_cfg.folders,
            );
            payload["working_dir"] = json!(safe_cwd);
        }
        // For RemoteVm, intentionally omit `working_dir`: the local desktop's
        // auto-created folder path does not exist on the remote Proxmox VM, so
        // the VM daemon should use its own configured workspace directory.
        if let Some(ref instructions) = request.project_instructions {
            payload["project_instructions"] = json!(instructions);
        }
        if let Some(ref name) = request.project_name {
            if !name.trim().is_empty() {
                payload["project_name"] = json!(name);
            }
        }
        if let Some(ref effort) = request.reasoning_effort {
            if !effort.trim().is_empty() {
                payload["reasoning_effort"] = json!(effort);
            }
        }

        let client = http_client(None);
        let resp_res = tokio::select! {
            _ = cancel.cancelled() => {
                state.turns.lock().await.remove(&request.thread_id);
                return Err("Cancelled".into());
            }
            res = client
                .post(format!("{base_url}/v1/chat/completions"))
                .bearer_auth(&token)
                .header("X-Atomic-Extensions", "1")
                .header("X-Atomic-Questions", "1")
                .json(&payload)
                .send() => res,
        };

        let mut resp = match resp_res {
            Ok(r) => r,
            Err(e) => {
                state.turns.lock().await.remove(&request.thread_id);
                return Err(format!("Failed to reach Atomic Agent: {e}"));
            }
        };

        if !resp.status().is_success() {
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            state.turns.lock().await.remove(&request.thread_id);
            return Err(format!("Atomic Agent error (HTTP {status}): {body}"));
        }

        let header_session_id = resp
            .headers()
            .get("x-atomic-session-id")
            .and_then(|v| v.to_str().ok())
            .map(|s| s.to_string());
        let header_completion_id = resp
            .headers()
            .get("x-atomic-completion-id")
            .and_then(|v| v.to_str().ok())
            .map(|s| s.to_string());

        if let Some(ref cid) = header_completion_id {
            *completion_id_slot.lock().await = Some(cid.clone());
        }

        let mut resolved_session_id = header_session_id.or(request.session_id.clone());
        if let Some(ref sid) = resolved_session_id {
            let _ = on_event.send(json!({
                "event": "session_id",
                "data": { "session_id": sid, "completion_id": header_completion_id },
            }));
        }

        let mut parser = SseBlockParser::default();
        let mut stream_err: Option<String> = None;

        loop {
            let next = tokio::select! {
                _ = cancel.cancelled() => {
                    break;
                }
                chunk = resp.chunk() => chunk,
            };
            match next {
                Ok(Some(bytes)) => {
                    let text = String::from_utf8_lossy(&bytes);
                    for (ev_name, data) in parser.push(&text) {
                        if data.trim() == "[DONE]" {
                            continue;
                        }
                        let parsed: Value =
                            serde_json::from_str(&data).unwrap_or_else(|_| Value::String(data));
                        if resolved_session_id.is_none() {
                            if let Some(sid) = parsed.get("session_id").and_then(|v| v.as_str()) {
                                resolved_session_id = Some(sid.to_string());
                            }
                        }
                        let event_key = ev_name.unwrap_or_else(|| "chunk".to_string());
                        let _ = on_event.send(json!({
                            "event": event_key,
                            "data": parsed,
                        }));
                    }
                }
                Ok(None) => break,
                Err(e) => {
                    stream_err = Some(format!("Atomic Agent stream error: {e}"));
                    break;
                }
            }
        }

        for (ev_name, data) in parser.finish() {
            if data.trim() == "[DONE]" {
                continue;
            }
            let parsed: Value =
                serde_json::from_str(&data).unwrap_or_else(|_| Value::String(data));
            let event_key = ev_name.unwrap_or_else(|| "chunk".to_string());
            let _ = on_event.send(json!({
                "event": event_key,
                "data": parsed,
            }));
        }

        state.turns.lock().await.remove(&request.thread_id);
        let _ = on_event.send(json!({ "event": "done", "data": { "session_id": resolved_session_id } }));

        if let Some(err) = stream_err {
            return Err(err);
        }

        Ok(json!({
            "sessionId": resolved_session_id,
            "cancelled": cancel.is_cancelled(),
        }))
    }
}

#[tauri::command]
pub async fn atomic_agent_cancel_turn<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AtomicAgentState>,
    thread_id: String,
) -> Result<(), String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (app, state, thread_id);
        return Ok(());
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let active = state.turns.lock().await.remove(&thread_id);
        if let Some(turn) = active {
            let cid = turn.completion_id.lock().await.clone();
            turn.cancel.cancel();
            if let Some(completion_id) = cid {
                if let Ok((base_url, token)) = ensure_daemon_running(&app, &state).await {
                    let client = http_client(Some(5));
                    let _ = client
                        .post(format!("{base_url}/v1/chat/completions/{completion_id}/cancel"))
                        .bearer_auth(&token)
                        .send()
                        .await;
                }
            }
        }
        Ok(())
    }
}

#[tauri::command]
pub async fn atomic_agent_resolve_approval<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AtomicAgentState>,
    request: ApprovalDecisionRequest,
) -> Result<Value, String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (app, state, request);
        return Err("Atomic Agent is available on desktop only".into());
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let (base_url, token) = ensure_daemon_running(&app, &state).await?;
        let client = http_client(Some(10));
        let mut body = json!({
            "approvalId": request.approval_id,
            "decision": request.decision,
        });
        if let Some(reason) = request.reason.filter(|s| !s.trim().is_empty()) {
            body["reason"] = json!(reason);
        }
        let resp = client
            .post(format!("{base_url}/api/approval/resolve"))
            .bearer_auth(&token)
            .json(&body)
            .send()
            .await
            .map_err(|e| format!("Failed to resolve approval: {e}"))?;
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        if !status.is_success() {
            return Err(format!("Approval resolve failed (HTTP {status}): {text}"));
        }
        Ok(serde_json::from_str(&text).unwrap_or_else(|_| json!({ "resolved": true })))
    }
}

#[tauri::command]
pub async fn atomic_agent_answer_question<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AtomicAgentState>,
    request: AnswerQuestionRequest,
) -> Result<Value, String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (app, state, request);
        return Err("Atomic Agent is available on desktop only".into());
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let (base_url, token) = ensure_daemon_running(&app, &state).await?;
        let client = http_client(Some(10));
        let mut body = json!({ "approvalId": request.approval_id });
        if request.skip == Some(true) {
            body["skip"] = json!(true);
        } else {
            if let Some(selected) = request.selected {
                body["selected"] = json!(selected);
            }
            if let Some(other) = request.other.filter(|s| !s.trim().is_empty()) {
                body["other"] = json!(other);
            }
        }
        let resp = client
            .post(format!("{base_url}/api/question/answer"))
            .bearer_auth(&token)
            .json(&body)
            .send()
            .await
            .map_err(|e| format!("Failed to answer question: {e}"))?;
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        if !status.is_success() {
            return Err(format!("Question answer failed (HTTP {status}): {text}"));
        }
        Ok(serde_json::from_str(&text).unwrap_or_else(|_| json!({ "resolved": true })))
    }
}

#[tauri::command]
pub async fn atomic_agent_submit_shell_secret<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AtomicAgentState>,
    request: ShellSecretRequest,
) -> Result<Value, String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (app, state, request);
        return Err("Atomic Agent is available on desktop only".into());
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let (base_url, token) = ensure_daemon_running(&app, &state).await?;
        let client = http_client(Some(10));
        let resp = client
            .post(format!("{base_url}/api/shell/secret"))
            .bearer_auth(&token)
            .json(&json!({
                "approvalId": request.approval_id,
                "secret": request.secret,
            }))
            .send()
            .await
            .map_err(|e| format!("Failed to submit shell secret: {e}"))?;
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        if !status.is_success() {
            return Err(format!("Shell secret failed (HTTP {status}): {text}"));
        }
        Ok(serde_json::from_str(&text).unwrap_or_else(|_| json!({ "resolved": true })))
    }
}

#[tauri::command]
pub async fn atomic_agent_steer<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AtomicAgentState>,
    session_id: String,
    text: String,
) -> Result<Value, String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (app, state, session_id, text);
        return Err("Atomic Agent is available on desktop only".into());
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let (base_url, token) = ensure_daemon_running(&app, &state).await?;
        let client = http_client(Some(10));
        let resp = client
            .post(format!("{base_url}/api/sessions/{session_id}/steer"))
            .bearer_auth(&token)
            .json(&json!({ "text": text }))
            .send()
            .await
            .map_err(|e| format!("Failed to steer session: {e}"))?;
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        if !status.is_success() {
            return Err(format!("Steer failed (HTTP {status}): {body}"));
        }
        Ok(serde_json::from_str(&body).unwrap_or_else(|_| json!({ "steered": true })))
    }
}

#[tauri::command]
pub async fn atomic_agent_compact<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AtomicAgentState>,
    session_id: String,
    instructions: Option<String>,
) -> Result<Value, String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (app, state, session_id, instructions);
        return Err("Atomic Agent is available on desktop only".into());
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let (base_url, token) = ensure_daemon_running(&app, &state).await?;
        let client = http_client(Some(300));
        let body = match instructions.filter(|s| !s.trim().is_empty()) {
            Some(inst) => json!({ "instructions": inst }),
            None => json!({}),
        };
        let resp = client
            .post(format!("{base_url}/api/sessions/{session_id}/compact"))
            .bearer_auth(&token)
            .json(&body)
            .send()
            .await
            .map_err(|e| format!("Failed to compact session: {e}"))?;
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        if !status.is_success() {
            return Err(format!("Compact failed (HTTP {status}): {text}"));
        }
        Ok(serde_json::from_str(&text).unwrap_or_else(|_| json!({ "ok": true })))
    }
}

#[tauri::command]
pub async fn atomic_agent_get_session<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AtomicAgentState>,
    session_id: String,
) -> Result<Value, String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (app, state, session_id);
        return Err("Atomic Agent is available on desktop only".into());
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let (base_url, token) = ensure_daemon_running(&app, &state).await?;
        let client = http_client(Some(10));
        let resp = client
            .get(format!("{base_url}/api/sessions/{session_id}"))
            .bearer_auth(&token)
            .send()
            .await
            .map_err(|e| format!("Failed to load session: {e}"))?;
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        if !status.is_success() {
            return Err(format!("Load session failed (HTTP {status}): {text}"));
        }
        serde_json::from_str(&text).map_err(|e| format!("Invalid session JSON: {e}"))
    }
}

#[tauri::command]
pub async fn atomic_agent_restore_file<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AtomicAgentState>,
    request: RestoreFileRequest,
) -> Result<Value, String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (app, state, request);
        return Err("Atomic Agent is available on desktop only".into());
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let (base_url, token) = ensure_daemon_running(&app, &state).await?;
        let client = http_client(Some(10));
        let resp = client
            .post(format!(
                "{base_url}/api/sessions/{}/fs/restore",
                request.session_id
            ))
            .bearer_auth(&token)
            .json(&json!({
                "path": request.path,
                "priorQuestions": request.prior_questions,
                "expectText": request.expect_text,
            }))
            .send()
            .await
            .map_err(|e| format!("Failed to restore file: {e}"))?;
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        if !status.is_success() {
            return Err(format!("Restore file failed (HTTP {status}): {text}"));
        }
        Ok(serde_json::from_str(&text).unwrap_or_else(|_| json!({ "ok": true })))
    }
}

#[tauri::command]
pub async fn atomic_agent_rewind_preview<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AtomicAgentState>,
    request: RewindPreviewRequest,
) -> Result<Value, String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (app, state, request);
        return Err("Atomic Agent is available on desktop only".into());
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let (base_url, token) = ensure_daemon_running(&app, &state).await?;
        let client = http_client(Some(15));
        let resp = client
            .post(format!(
                "{base_url}/api/sessions/{}/rewind/preview",
                request.session_id
            ))
            .bearer_auth(&token)
            .json(&json!({
                "priorQuestions": request.prior_questions,
                "expectText": request.expect_text,
            }))
            .send()
            .await
            .map_err(|e| format!("Failed to preview rewind: {e}"))?;
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        if !status.is_success() {
            return Err(format!("Rewind preview failed (HTTP {status}): {text}"));
        }
        serde_json::from_str(&text).map_err(|e| format!("Invalid rewind preview JSON: {e}"))
    }
}

#[tauri::command]
pub async fn atomic_agent_rewind<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AtomicAgentState>,
    request: RewindSessionRequest,
) -> Result<Value, String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (app, state, request);
        return Err("Atomic Agent is available on desktop only".into());
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let (base_url, token) = ensure_daemon_running(&app, &state).await?;
        let client = http_client(Some(30));
        let resp = client
            .post(format!(
                "{base_url}/api/sessions/{}/rewind",
                request.session_id
            ))
            .bearer_auth(&token)
            .json(&json!({
                "priorQuestions": request.prior_questions,
                "expectText": request.expect_text,
                "files": request.files,
                "conversation": request.conversation,
            }))
            .send()
            .await
            .map_err(|e| format!("Failed to rewind session: {e}"))?;
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        if !status.is_success() {
            return Err(format!("Rewind failed (HTTP {status}): {text}"));
        }
        serde_json::from_str(&text).map_err(|e| format!("Invalid rewind response JSON: {e}"))
    }
}

#[tauri::command]
pub async fn atomic_agent_stop(state: State<'_, AtomicAgentState>) -> Result<(), String> {
    kill_daemon(&state).await;
    Ok(())
}

#[tauri::command]
pub async fn atomic_agent_get_environment<R: Runtime>(
    app: AppHandle<R>,
) -> Result<Value, String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = app;
        return Ok(json!({
            "target": "local_sandbox",
            "folders": [],
            "capabilities": {
                "browser": false,
                "subagents": false,
                "github": false,
                "lsp": false,
                "webSearch": false
            },
            "remoteVm": {
                "name": "Proxmox Sandbox VM",
                "baseUrl": "",
                "hasApiKey": false,
                "allowTurbo": true,
                "defaultTurbo": true,
                "ollamaBaseUrl": ""
            },
            "hasGithubToken": false,
            "guardOnFailure": "ask",
            "allowTurbo": false,
            "defaultTurbo": false,
            "bwrapAvailable": false,
            "sandboxWorkspacePath": ""
        }));
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let state_dir = resolve_state_dir(&app);
        let cfg = environment::load_environment(&state_dir);
        let bwrap_available = if cfg!(target_os = "linux") {
            find_on_path("bwrap").is_some()
        } else {
            true
        };
        let view = cfg.to_public_view(&state_dir, bwrap_available);
        serde_json::to_value(view).map_err(|e| format!("Failed to serialize environment: {e}"))
    }
}

#[tauri::command]
pub async fn atomic_agent_save_environment<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AtomicAgentState>,
    request: environment::SaveAgentEnvironmentRequest,
) -> Result<Value, String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (app, state, request);
        return Err("Atomic Agent environment settings are available on desktop only".into());
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let state_dir = resolve_state_dir(&app);
        let existing = environment::load_environment(&state_dir);
        let portable_root = std::env::var("ATOMIC_CHAT_PORTABLE_ROOT")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from);
        let home_dir = std::env::var_os("HOME").map(PathBuf::from);

        let mut validated_folders: Vec<environment::GrantedFolder> = Vec::new();
        let mut seen = std::collections::HashSet::new();
        for folder in &request.folders {
            let canonical = environment::validate_granted_folder(
                &folder.path,
                &state_dir,
                portable_root.as_deref(),
                home_dir.as_deref(),
            )?;
            let canon_str = canonical.to_string_lossy().to_string();
            if seen.insert(canon_str.clone()) {
                validated_folders.push(environment::GrantedFolder {
                    path: canon_str,
                    access: folder.access,
                });
            }
        }

        let next_remote_key = if request.clear_remote_api_key {
            String::new()
        } else if !request.remote_vm.api_key.trim().is_empty() {
            request.remote_vm.api_key.trim().to_string()
        } else {
            existing.remote_vm.api_key.clone()
        };

        let next_github_token = if request.clear_github_token {
            String::new()
        } else if !request.github_token.trim().is_empty() {
            request.github_token.trim().to_string()
        } else {
            existing.github_token.clone()
        };

        let next_cfg = environment::AgentEnvironmentConfig {
            target: request.target,
            folders: validated_folders,
            capabilities: request.capabilities,
            remote_vm: environment::RemoteVmConfig {
                name: if request.remote_vm.name.trim().is_empty() {
                    "Proxmox Sandbox VM".to_string()
                } else {
                    request.remote_vm.name.trim().to_string()
                },
                base_url: request.remote_vm.base_url.trim().trim_end_matches('/').to_string(),
                api_key: next_remote_key,
                allow_turbo: request.remote_vm.allow_turbo,
                default_turbo: request.remote_vm.default_turbo,
                ollama_base_url: request
                    .remote_vm
                    .ollama_base_url
                    .trim()
                    .trim_end_matches('/')
                    .to_string(),
            },
            github_token: next_github_token.clone(),
            guard_on_failure: environment::normalize_guard_on_failure(&request.guard_on_failure),
        };

        let target_changed = existing.target != next_cfg.target;
        let mounts_changed = existing.sandbox_fingerprint() != next_cfg.sandbox_fingerprint();
        let caps_changed = existing.capabilities != next_cfg.capabilities
            || existing.guard_on_failure != next_cfg.guard_on_failure
            || existing.github_token != next_cfg.github_token;

        environment::save_environment(&state_dir, &next_cfg, write_owner_only)?;
        environment::ensure_default_guard_md(&state_dir, write_owner_only)?;

        // Update local config.json and optional GITHUB_TOKEN in .env.
        let config_path = state_dir.join("config.json");
        let existing_config = std::fs::read_to_string(&config_path).ok();
        let merged =
            environment::merge_environment_into_agent_config(existing_config.as_deref(), &next_cfg)?;
        write_owner_only(&config_path, &merged)?;

        let dotenv_path = state_dir.join(".env");
        if !next_github_token.is_empty() {
            let existing_env = std::fs::read_to_string(&dotenv_path).unwrap_or_default();
            let updated_env = upsert_dotenv_content(&existing_env, "GITHUB_TOKEN", &next_github_token);
            write_owner_only(&dotenv_path, &updated_env)?;
        } else if request.clear_github_token && dotenv_path.exists() {
            let existing_env = std::fs::read_to_string(&dotenv_path).unwrap_or_default();
            let updated_env = remove_dotenv_key(&existing_env, "GITHUB_TOKEN");
            write_owner_only(&dotenv_path, &updated_env)?;
        }

        // Restart managed local sandbox daemon when switching target, folders, or capabilities.
        if target_changed || mounts_changed || caps_changed {
            kill_daemon(&state).await;
        }

        let bwrap_available = if cfg!(target_os = "linux") {
            find_on_path("bwrap").is_some()
        } else {
            true
        };
        let view = next_cfg.to_public_view(&state_dir, bwrap_available);
        serde_json::to_value(view).map_err(|e| format!("Failed to serialize environment: {e}"))
    }
}

#[tauri::command]
pub async fn atomic_agent_test_remote_vm<R: Runtime>(
    app: AppHandle<R>,
    base_url: String,
    api_key: Option<String>,
) -> Result<Value, String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (app, base_url, api_key);
        return Err("Atomic Agent is available on desktop only".into());
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let normalized = normalize_remote_vm_url(&base_url)?;
        let token = match api_key.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(k) => k.to_string(),
            None => {
                let state_dir = resolve_state_dir(&app);
                environment::load_environment(&state_dir)
                    .remote_vm
                    .api_key
                    .trim()
                    .to_string()
            }
        };

        let client = http_client(Some(8));
        let health_resp = client
            .get(format!("{normalized}/health"))
            .send()
            .await
            .map_err(|e| format!("Cannot reach {normalized}/health: {e}"))?;
        if !health_resp.status().is_success() {
            return Err(format!(
                "Remote server health check failed (HTTP {})",
                health_resp.status()
            ));
        }
        let health_json: Value = health_resp.json().await.unwrap_or_else(|_| json!({}));

        if token.is_empty() {
            return Ok(json!({
                "ok": false,
                "reachable": true,
                "authenticated": false,
                "message": "Server is reachable, but API key is empty.",
                "health": health_json,
            }));
        }

        let auth_resp = client
            .get(format!("{normalized}/api/coding-mode"))
            .bearer_auth(&token)
            .send()
            .await
            .map_err(|e| format!("Auth check failed: {e}"))?;
        let authenticated = auth_resp.status().is_success();
        Ok(json!({
            "ok": authenticated,
            "reachable": true,
            "authenticated": authenticated,
            "message": if authenticated {
                "Connected and authenticated with remote Atomic Agent VM."
            } else {
                "Reachable, but API key was rejected (HTTP 401/403)."
            },
            "health": health_json,
        }))
    }
}

#[tauri::command]
pub async fn atomic_agent_get_guard_rules<R: Runtime>(
    app: AppHandle<R>,
) -> Result<String, String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = app;
        return Ok(environment::default_guard_md());
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let state_dir = resolve_state_dir(&app);
        Ok(environment::load_guard_md(&state_dir))
    }
}

#[tauri::command]
pub async fn atomic_agent_save_guard_rules<R: Runtime>(
    app: AppHandle<R>,
    content: String,
) -> Result<(), String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (app, content);
        return Err("Guard rules are available on desktop only".into());
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let state_dir = resolve_state_dir(&app);
        environment::save_guard_md(&state_dir, &content, write_owner_only)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn provider_id_slugifies_to_kebab_case() {
        assert_eq!(atomic_agent_provider_id("ollama"), "ac-ollama");
        assert_eq!(atomic_agent_provider_id("OpenRouter"), "ac-openrouter");
        assert_eq!(
            atomic_agent_provider_id("my_custom Provider!"),
            "ac-my-custom-provider"
        );
    }

    #[test]
    fn normalizes_base_url_without_v1_suffix() {
        assert_eq!(
            normalize_atomic_agent_base_url("http://localhost:11434/v1/"),
            "http://localhost:11434"
        );
        assert_eq!(
            normalize_atomic_agent_base_url("https://openrouter.ai/api/v1"),
            "https://openrouter.ai/api"
        );
        assert_eq!(
            normalize_atomic_agent_base_url("https://api.openai.com/v1"),
            "https://api.openai.com"
        );
    }

    #[test]
    fn merges_provider_preserving_existing_sections() {
        let existing = r#"{"agent":{"maxSteps":50},"mcp":{"servers":{}}}"#;
        let req = SyncProviderRequest {
            provider_id: "anthropic".into(),
            base_url: "https://api.anthropic.com/v1".into(),
            api_key: Some("sk-ant-test".into()),
            model: "claude-sonnet-4-6".into(),
            context_window: Some(200_000),
            supports_vision: true,
            supports_tools: true,
            custom_headers: HashMap::new(),
            reasoning_effort: Some("high".into()),
        };
        let (serialized, entry_id, env_var) =
            merge_provider_into_config(Some(existing), &req).unwrap();
        assert_eq!(entry_id, "ac-anthropic");
        assert_eq!(env_var.as_deref(), Some("AC_AC_ANTHROPIC_API_KEY"));

        let parsed: Value = serde_json::from_str(&serialized).unwrap();
        assert_eq!(parsed["agent"]["maxSteps"], 50);
        assert_eq!(parsed["llm"]["activeTextProvider"], "ac-anthropic");
        let entry = &parsed["llm"]["providers"][0];
        assert_eq!(entry["kind"], "openai-compatible");
        assert_eq!(entry["baseUrl"], "https://api.anthropic.com");
        assert_eq!(entry["modelMode"], "cloud");
        assert_eq!(entry["apiKeyHeader"], "x-api-key");
        assert_eq!(entry["headers"]["anthropic-version"], "2023-06-01");
        assert!(entry.get("apiKey").is_none());
        assert!(entry.get("extraBody").is_none());
    }

    #[test]
    fn lan_ollama_uses_append_only_cloud_mode_and_forwards_reasoning_effort() {
        assert!(is_local_url("http://192.168.68.58:11434"));
        assert!(is_local_url("http://10.0.0.5:11434/v1"));
        assert!(is_local_url("http://172.16.4.12:11434"));
        assert!(is_local_url("http://ollama.local:11434"));
        assert!(!is_local_url("https://api.openai.com/v1"));
        assert!(!is_local_url("https://openrouter.ai/api/v1"));

        let req = SyncProviderRequest {
            provider_id: "ollama".into(),
            base_url: "http://192.168.68.58:11434/v1".into(),
            api_key: None,
            model: "qwen4:35b-a3b-q4_K_M".into(),
            context_window: Some(262_144),
            supports_vision: true,
            supports_tools: true,
            custom_headers: HashMap::new(),
            reasoning_effort: Some("high".into()),
        };
        let (serialized, _, _) = merge_provider_into_config(None, &req).unwrap();
        let parsed: Value = serde_json::from_str(&serialized).unwrap();
        let entry = &parsed["llm"]["providers"][0];
        assert_eq!(entry["modelMode"], "cloud");
        assert_eq!(entry["extraBody"]["reasoning_effort"], "high");

        let req_off = SyncProviderRequest {
            reasoning_effort: Some("off".into()),
            ..req.clone()
        };
        let (serialized_off, _, _) = merge_provider_into_config(None, &req_off).unwrap();
        let parsed_off: Value = serde_json::from_str(&serialized_off).unwrap();
        assert_eq!(
            parsed_off["llm"]["providers"][0]["extraBody"]["reasoning_effort"],
            "none"
        );

        let req_xhigh = SyncProviderRequest {
            reasoning_effort: Some("xhigh".into()),
            ..req.clone()
        };
        let (serialized_xhigh, _, _) = merge_provider_into_config(None, &req_xhigh).unwrap();
        let parsed_xhigh: Value = serde_json::from_str(&serialized_xhigh).unwrap();
        assert_eq!(
            parsed_xhigh["llm"]["providers"][0]["extraBody"]["reasoning_effort"],
            "xhigh"
        );

        let req_auto = SyncProviderRequest {
            reasoning_effort: None,
            ..req
        };
        let (serialized_auto, _, _) = merge_provider_into_config(None, &req_auto).unwrap();
        let parsed_auto: Value = serde_json::from_str(&serialized_auto).unwrap();
        assert!(parsed_auto["llm"]["providers"][0].get("extraBody").is_none());
    }

    #[test]
    fn resolves_openai_chat_completions_url_with_v1_normalization() {
        assert_eq!(
            resolve_openai_chat_completions_url("http://localhost:11434"),
            "http://localhost:11434/v1/chat/completions"
        );
        assert_eq!(
            resolve_openai_chat_completions_url("http://localhost:11434/v1/"),
            "http://localhost:11434/v1/chat/completions"
        );
        assert_eq!(
            resolve_openai_chat_completions_url("https://generativelanguage.googleapis.com/v1beta/openai"),
            "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions"
        );
        assert_eq!(
            resolve_openai_chat_completions_url("http://localhost:11434/v1/chat/completions"),
            "http://localhost:11434/v1/chat/completions"
        );
    }

    #[test]
    fn upserts_dotenv_preserving_unrelated_keys() {
        let existing = "FOO=bar\nAC_AC_OPENAI_API_KEY=old\n";
        let updated = upsert_dotenv_content(existing, "AC_AC_OPENAI_API_KEY", "sk-new-123");
        assert!(updated.contains("FOO=bar\n"));
        assert!(updated.contains("AC_AC_OPENAI_API_KEY=sk-new-123\n"));
        assert!(!updated.contains("old"));
    }

    #[test]
    fn parses_split_sse_frames() {
        let mut parser = SseBlockParser::default();
        let a = parser.push("event: plan_updated\ndata: {\"plan\":");
        assert!(a.is_empty());
        let b = parser.push("{\"items\":[]}}\n\ndata: {\"choices\":[]}\r\n\r\n");
        assert_eq!(b.len(), 2);
        assert_eq!(b[0].0.as_deref(), Some("plan_updated"));
        assert_eq!(b[0].1, "{\"plan\":{\"items\":[]}}");
        assert_eq!(b[1].0, None);
        assert_eq!(b[1].1, "{\"choices\":[]}");
    }
}
