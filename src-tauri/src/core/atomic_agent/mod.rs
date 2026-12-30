//! Managed `atomic-agent` (`AtomicBot-ai/atomic-agent`) sidecar daemon for Agent mode.
//!
//! Launches `atomic-agent serve` lazily on loopback with an ephemeral bearer token passed over
//! `--api-key-stdin` and `--parent-pid`, keeping all state inside the portable profile directory
//! (`ATOMIC_AGENT_STATE_DIR`). All HTTP/SSE traffic stays inside Rust `reqwest` so bearer tokens
//! never reach the webview and WebKitGTK CORS/fetch quirks are bypassed.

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
}

fn default_true() -> bool {
    true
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
    let lower = base_url.to_ascii_lowercase();
    lower.contains("://localhost")
        || lower.contains("://127.0.0.1")
        || lower.contains("://[::1]")
        || lower.contains("://0.0.0.0")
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

    let mut provider_entry = json!({
        "id": entry_id,
        "kind": kind,
        "baseUrl": base_url,
        "defaultChatModel": req.model,
        "model": req.model,
        "modelMode": if local { "local" } else { "cloud" },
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
async fn ensure_daemon_running<R: Runtime>(
    app: &AppHandle<R>,
    state: &AtomicAgentState,
) -> Result<(String, String), String> {
    if crate::shutdown::quit_started() {
        return Err("Atomic Chat is shutting down".into());
    }

    let mut guard = state.daemon.lock().await;
    if let Some(running) = guard.as_mut() {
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

    let binary = resolve_binary(app).ok_or_else(|| {
        "Atomic Agent binary not found. Re-run ./scripts/install-kde-portable.sh to bundle atomic-agent, or install atomic-agent on PATH."
            .to_string()
    })?;
    let state_dir = resolve_state_dir(app);
    std::fs::create_dir_all(&state_dir)
        .map_err(|e| format!("Failed to create Atomic Agent state dir {}: {e}", state_dir.display()))?;

    let port = pick_free_loopback_port()?;
    let api_key = generate_ephemeral_key();
    let base_url = format!("http://127.0.0.1:{port}");
    let parent_pid = std::process::id().to_string();

    let mut cmd = Command::new(&binary);
    cmd.arg("serve")
        .arg("--host")
        .arg("127.0.0.1")
        .arg("--port")
        .arg(port.to_string())
        .arg("--api-key-stdin")
        .arg("--parent-pid")
        .arg(&parent_pid)
        .env("ATOMIC_AGENT_STATE_DIR", &state_dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to launch {}: {e}", binary.display()))?;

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
                format!("Atomic Agent exited during startup ({status})")
            } else {
                format!("Atomic Agent exited during startup ({status}): {err_output}")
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
        "[atomic-agent] daemon ready at {} (bin={}, state={})",
        base_url,
        binary.display(),
        state_dir.display()
    );

    *guard = Some(RunningDaemon {
        child,
        base_url: base_url.clone(),
        api_key: api_key.clone(),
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
        }));
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let binary = resolve_binary(&app);
        let state_dir = resolve_state_dir(&app);
        let running = {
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
        Ok(json!({
            "available": binary.is_some(),
            "running": running,
            "binaryPath": binary.map(|p| p.to_string_lossy().to_string()),
            "stateDir": state_dir.to_string_lossy().to_string(),
            "version": version,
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

        let config_path = state_dir.join("config.json");
        let existing_config = std::fs::read_to_string(&config_path).ok();
        let (next_config, entry_id, env_var) =
            merge_provider_into_config(existing_config.as_deref(), &request)?;
        write_owner_only(&config_path, &next_config)?;

        if let (Some(ref key_name), Some(ref key_val)) = (&env_var, &request.api_key) {
            let trimmed = key_val.trim();
            if !trimmed.is_empty() {
                let dotenv_path = state_dir.join(".env");
                let existing_env = std::fs::read_to_string(&dotenv_path).unwrap_or_default();
                let next_env = upsert_dotenv_content(&existing_env, key_name, trimmed);
                write_owner_only(&dotenv_path, &next_env)?;
            }
        }

        // If the daemon is already up, push the secret and active provider live so
        // no restart is needed. If it isn't up yet, starting it next will read config.json + .env.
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

        let mut payload = json!({
            "model": "atomic-agent",
            "stream": true,
            "stream_options": { "include_usage": true },
            "messages": [{ "role": "user", "content": request.message }],
        });
        if let Some(ref sid) = request.session_id {
            if !sid.trim().is_empty() {
                payload["session_id"] = json!(sid);
            }
        }
        if let Some(ref cwd) = request.working_dir {
            if !cwd.trim().is_empty() {
                payload["working_dir"] = json!(cwd);
            }
        }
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
pub async fn atomic_agent_stop(state: State<'_, AtomicAgentState>) -> Result<(), String> {
    kill_daemon(&state).await;
    Ok(())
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
        assert_eq!(entry["apiKeyHeader"], "x-api-key");
        assert_eq!(entry["headers"]["anthropic-version"], "2023-06-01");
        assert!(entry.get("apiKey").is_none());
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
