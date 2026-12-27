//! Single-folder portable containment for Linux / KDE Plasma installs.
//!
//! When an install directory contains the `atomic-chat-portable` marker file
//! (either next to the `Atomic-Chat` binary or in its parent install root when
//! installed under `<root>/bin/Atomic-Chat`), or when `ATOMIC_CHAT_PORTABLE_ROOT`
//! is set, all application configuration, models, threads, logs, WebKitGTK
//! storage, window state, and shader/media caches stay strictly inside
//! `<root>/profile/`.
//!
//! To preserve native KDE Plasma theming (Breeze GTK theme, fonts, cursors,
//! color scheme) without leaking writes into `$HOME/.config` or `$HOME/.local`,
//! read-only symlinks to host theme configs are placed in the isolated
//! `XDG_CONFIG_HOME` and host data dirs remain on `XDG_DATA_DIRS`.
//!
//! Whenever Atomic Chat launches an external host process (Dolphin via
//! `xdg-open`, a browser, an editor, a terminal, or an agent CLI), the original
//! host XDG environment saved in `ATOMIC_CHAT_HOST_*` is restored so external
//! apps never write their own state into Atomic Chat's portable folder.

use std::ffi::{OsStr, OsString};
use std::fs;
use std::path::{Component, Path, PathBuf};

/// Marker file placed in the single-folder install root (or next to the binary)
/// to opt into self-contained portable mode automatically on every launch.
pub const PORTABLE_MARKER: &str = "atomic-chat-portable";

/// Explicit environment override naming the portable root directory.
pub const PORTABLE_ROOT_ENV: &str = "ATOMIC_CHAT_PORTABLE_ROOT";

/// Profile directory env var honoured by `core::app::commands`.
const PROFILE_DIR_ENV: &str = "ATOMIC_CHAT_PROFILE_DIR";

/// Sentinel stored in `ATOMIC_CHAT_HOST_*` when an env var was originally unset.
const UNSET_SENTINEL: &str = "__ATOMIC_CHAT_UNSET__";

/// Pairs of `(live_env_var, saved_host_env_var)` redirected in portable mode.
const PORTABLE_HOST_ENV_PAIRS: &[(&str, &str)] = &[
    ("XDG_CONFIG_HOME", "ATOMIC_CHAT_HOST_XDG_CONFIG_HOME"),
    ("XDG_DATA_HOME", "ATOMIC_CHAT_HOST_XDG_DATA_HOME"),
    ("XDG_CACHE_HOME", "ATOMIC_CHAT_HOST_XDG_CACHE_HOME"),
    ("XDG_STATE_HOME", "ATOMIC_CHAT_HOST_XDG_STATE_HOME"),
    ("XDG_DATA_DIRS", "ATOMIC_CHAT_HOST_XDG_DATA_DIRS"),
    ("GST_REGISTRY_1_0", "ATOMIC_CHAT_HOST_GST_REGISTRY_1_0"),
    (
        "__GL_SHADER_DISK_CACHE_PATH",
        "ATOMIC_CHAT_HOST_NVIDIA_SHADER_CACHE",
    ),
    (
        "MESA_SHADER_CACHE_DIR",
        "ATOMIC_CHAT_HOST_MESA_SHADER_CACHE",
    ),
    ("FONTCONFIG_FILE", "ATOMIC_CHAT_HOST_FONTCONFIG_FILE"),
];

/// Host config entries symlinked read-only into `<portable>/profile/xdg/config`
/// so GTK3 / KDE portals inherit the user's Breeze theme, icons, fonts, and
/// dark-mode preference while writes stay inside the portable folder.
/// (`gtk-3.0` is bridged separately by `setup_gtk3_theme_bridge` so we can
/// layer compact KDE Breeze headerbar CSS on top of the host's `gtk.css`.)
#[cfg(any(target_os = "linux", test))]
const KDE_HOST_CONFIG_BRIDGES: &[&str] = &["kdeglobals", "fontconfig", "Trolltech.conf"];

/// Layout of all directories managed inside a portable install root.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PortableLayout {
    pub root: PathBuf,
    pub profile: PathBuf,
    pub data: PathBuf,
    pub webview: PathBuf,
    pub xdg_config: PathBuf,
    pub xdg_data: PathBuf,
    pub xdg_cache: PathBuf,
    pub xdg_state: PathBuf,
    pub gst_registry: PathBuf,
    pub nvidia_shader_cache: PathBuf,
    pub mesa_shader_cache: PathBuf,
}

impl PortableLayout {
    pub fn from_root(root: impl Into<PathBuf>) -> Self {
        let root = root.into();
        let profile = root.join("profile");
        let xdg = profile.join("xdg");
        let xdg_cache = xdg.join("cache");
        Self {
            data: profile.join("data"),
            webview: profile.join("webview"),
            xdg_config: xdg.join("config"),
            xdg_data: xdg.join("data"),
            gst_registry: xdg_cache.join("gstreamer-1.0").join("registry.bin"),
            nvidia_shader_cache: xdg_cache.join("nvidia"),
            mesa_shader_cache: xdg_cache.join("mesa"),
            xdg_cache,
            xdg_state: xdg.join("state"),
            profile,
            root,
        }
    }

    pub fn ensure_dirs(&self) -> std::io::Result<()> {
        for dir in [
            &self.profile,
            &self.data,
            &self.webview,
            &self.xdg_config,
            &self.xdg_data,
            &self.xdg_cache,
            &self.xdg_state,
            &self.nvidia_shader_cache,
            &self.mesa_shader_cache,
        ] {
            fs::create_dir_all(dir)?;
        }
        if let Some(gst_dir) = self.gst_registry.parent() {
            fs::create_dir_all(gst_dir)?;
        }
        Ok(())
    }
}

fn validate_absolute_dir(value: Option<OsString>) -> Option<PathBuf> {
    let path = PathBuf::from(value?);
    if path.as_os_str().is_empty()
        || !path.is_absolute()
        || path
            .components()
            .any(|component| matches!(component, Component::ParentDir))
    {
        return None;
    }
    Some(path)
}

/// Pure portable-root detection for unit testing without mutating global env.
///
/// Precedence:
/// 1. Explicit `ATOMIC_CHAT_PORTABLE_ROOT` (if valid absolute path).
/// 2. `<exe_dir>/atomic-chat-portable` -> portable root is `<exe_dir>`.
/// 3. `<exe_dir>/../atomic-chat-portable` (standard `<root>/bin/Atomic-Chat`
///    layout) -> portable root is `<exe_dir>/..`.
pub fn detect_portable_root_from(
    env_override: Option<OsString>,
    exe_path: Option<&Path>,
) -> Option<PathBuf> {
    if let Some(root) = validate_absolute_dir(env_override) {
        return Some(root);
    }

    let exe_dir = exe_path?.parent()?;
    if exe_dir.join(PORTABLE_MARKER).is_file() {
        return Some(exe_dir.to_path_buf());
    }
    if let Some(parent) = exe_dir.parent() {
        if parent.join(PORTABLE_MARKER).is_file() {
            return Some(parent.to_path_buf());
        }
    }
    None
}

/// Detect the active portable root for this process, if any.
pub fn detect_portable_root() -> Option<PathBuf> {
    let env_override = std::env::var_os(PORTABLE_ROOT_ENV);
    let exe = std::env::current_exe().ok();
    detect_portable_root_from(env_override, exe.as_deref())
}

/// Returns true when the current process is running in single-folder portable mode.
pub fn is_portable_mode() -> bool {
    detect_portable_root().is_some()
}

/// Return the real host value for an environment variable that portable mode
/// redirected (or the current process value when not in portable mode).
pub fn host_env_value(key: &str) -> Option<String> {
    if let Some((_, saved_key)) = PORTABLE_HOST_ENV_PAIRS.iter().find(|(live, _)| *live == key) {
        if let Ok(saved) = std::env::var(saved_key) {
            return if saved == UNSET_SENTINEL || saved.trim().is_empty() {
                None
            } else {
                Some(saved)
            };
        }
    }
    std::env::var(key)
        .ok()
        .filter(|value| !value.trim().is_empty())
}

/// Snapshot a host environment variable into `saved_key` if not already saved.
#[cfg(target_os = "linux")]
fn snapshot_host_env(live_key: &str, saved_key: &str) {
    if std::env::var_os(saved_key).is_some() {
        return;
    }
    match std::env::var_os(live_key) {
        Some(value) if !value.is_empty() => std::env::set_var(saved_key, value),
        _ => std::env::set_var(saved_key, UNSET_SENTINEL),
    }
}

/// Build `XDG_DATA_DIRS` that still sees user-installed KDE themes/icons/fonts
/// in the real host `~/.local/share` while `XDG_DATA_HOME` points inside the
/// portable folder.
#[cfg(any(target_os = "linux", test))]
fn merged_xdg_data_dirs(
    host_data_home: Option<&Path>,
    home_dir: Option<&Path>,
    current_data_dirs: Option<&OsStr>,
) -> OsString {
    let mut entries: Vec<PathBuf> = Vec::new();
    let user_share = host_data_home
        .map(PathBuf::from)
        .or_else(|| home_dir.map(|h| h.join(".local").join("share")));
    if let Some(share) = user_share {
        entries.push(share);
    }

    let existing = current_data_dirs
        .filter(|v| !v.is_empty())
        .map(OsStr::to_os_string)
        .unwrap_or_else(|| OsString::from("/usr/local/share:/usr/share"));

    for dir in std::env::split_paths(&existing) {
        if !dir.as_os_str().is_empty() && !entries.contains(&dir) {
            entries.push(dir);
        }
    }

    std::env::join_paths(entries).unwrap_or(existing)
}

/// Bridge read-only KDE/GTK theme config entries from `host_config_dir` into
/// `portable_xdg_config` using symlinks, without ever writing back to the host.
#[cfg(any(target_os = "linux", test))]
fn bridge_kde_theme_configs(host_config_dir: &Path, portable_xdg_config: &Path) {
    #[cfg(unix)]
    for entry in KDE_HOST_CONFIG_BRIDGES {
        let src = host_config_dir.join(entry);
        let dst = portable_xdg_config.join(entry);
        if !src.exists() {
            continue;
        }
        match fs::symlink_metadata(&dst) {
            Ok(meta) if meta.file_type().is_symlink() => {
                // Keep symlink pointing at the current host config if moved.
                if fs::read_link(&dst).ok().as_deref() != Some(src.as_path()) {
                    let _ = fs::remove_file(&dst);
                    let _ = std::os::unix::fs::symlink(&src, &dst);
                }
            }
            Ok(_) => {
                // Real user-created file/dir in portable config: leave it intact.
            }
            Err(_) => {
                let _ = std::os::unix::fs::symlink(&src, &dst);
            }
        }
    }
}

/// Resolve the user's real host `~/.config` (or `$XDG_CONFIG_HOME`) directory,
/// even after portable mode has redirected `XDG_CONFIG_HOME`.
#[cfg(any(target_os = "linux", test))]
pub fn host_config_dir() -> Option<PathBuf> {
    host_env_value("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")))
}

/// Render compact GTK3 Wayland headerbar CSS matching KDE Plasma Breeze's slim
/// native window titlebar height instead of GNOME's 46px `GtkHeaderBar`.
#[cfg(any(target_os = "linux", test))]
fn compact_kde_titlebar_css(height_px: u32) -> String {
    let height = height_px.clamp(18, 48);
    let button_size = height.saturating_sub(8).max(14);
    format!(
        r#"
/* Atomic Chat KDE: match KWin Breeze slim titlebar height ({height}px) */
window headerbar,
window.csd headerbar,
headerbar,
headerbar.titlebar,
headerbar.default-decoration,
.titlebar:not(headerbar) {{
  min-height: {height}px;
  padding-top: 0px;
  padding-bottom: 0px;
  padding-left: 6px;
  padding-right: 6px;
  margin-top: 0px;
  margin-bottom: 0px;
}}
window headerbar > *,
window.csd headerbar > * {{
  margin-top: 0px;
  margin-bottom: 0px;
  padding-top: 0px;
  padding-bottom: 0px;
}}
window headerbar .title,
window headerbar label.title,
headerbar .title {{
  min-height: {height}px;
  padding-top: 0px;
  padding-bottom: 0px;
  margin-top: 0px;
  margin-bottom: 0px;
  font-size: 92%;
}}
window headerbar button.titlebutton,
window.csd headerbar button.titlebutton,
headerbar button.titlebutton,
.titlebar button.titlebutton {{
  min-height: {button_size}px;
  min-width: {button_size}px;
  padding: 1px;
  margin-top: 0px;
  margin-bottom: 0px;
}}
"#
    )
}

/// Compose `<portable_xdg_config>/gtk-3.0/` so it inherits KDE Plasma's live
/// `settings.ini`, `colors.css`, `assets/`, etc. via read-only symlinks while
/// generating a scoped `gtk.css` that imports the host's `gtk.css` (if any)
/// and optionally layers compact KDE Breeze titlebar sizing on top.
#[cfg(any(target_os = "linux", test))]
pub fn setup_gtk3_theme_bridge(
    host_config_dir: Option<&Path>,
    portable_xdg_config: &Path,
    compact_titlebar_height: Option<u32>,
) {
    let dst_gtk3 = portable_xdg_config.join("gtk-3.0");

    // Migrate cleanly if an earlier launch created `gtk-3.0` as a directory symlink.
    if let Ok(meta) = fs::symlink_metadata(&dst_gtk3) {
        if meta.file_type().is_symlink() {
            let _ = fs::remove_file(&dst_gtk3);
        }
    }
    if fs::create_dir_all(&dst_gtk3).is_err() {
        return;
    }

    let host_gtk3 = host_config_dir.map(|d| d.join("gtk-3.0"));
    #[cfg(unix)]
    if let Some(ref src_dir) = host_gtk3 {
        if let Ok(entries) = fs::read_dir(src_dir) {
            for entry in entries.flatten() {
                let name = entry.file_name();
                if name == OsStr::new("gtk.css") {
                    continue;
                }
                let src = entry.path();
                let dst = dst_gtk3.join(&name);
                match fs::symlink_metadata(&dst) {
                    Ok(meta) if meta.file_type().is_symlink() => {
                        if fs::read_link(&dst).ok().as_deref() != Some(src.as_path()) {
                            let _ = fs::remove_file(&dst);
                            let _ = std::os::unix::fs::symlink(&src, &dst);
                        }
                    }
                    Ok(_) => {}
                    Err(_) => {
                        let _ = std::os::unix::fs::symlink(&src, &dst);
                    }
                }
            }
        }
    }

    let mut css = String::new();
    if let Some(ref src_dir) = host_gtk3 {
        let host_css = src_dir.join("gtk.css");
        if host_css.is_file() {
            let encoded = host_css
                .to_string_lossy()
                .replace('%', "%25")
                .replace(' ', "%20")
                .replace('"', "%22");
            css.push_str(&format!("@import url(\"file://{encoded}\");\n"));
        }
    }
    if let Some(height) = compact_titlebar_height {
        css.push_str(&compact_kde_titlebar_css(height));
    }

    let dst_css = dst_gtk3.join("gtk.css");
    if css.is_empty() {
        let _ = fs::remove_file(&dst_css);
    } else {
        let _ = fs::write(&dst_css, css);
    }
}

/// Initialize single-folder portable containment before GTK/WebKitGTK or Tauri
/// starts. Returns the active `PortableLayout` when portable mode is enabled.
///
/// Must be called early in `main()` on the main thread before spawning threads.
#[cfg(target_os = "linux")]
pub fn bootstrap_portable_env() -> Option<PortableLayout> {
    let root = detect_portable_root()?;
    let layout = PortableLayout::from_root(&root);

    if let Err(err) = layout.ensure_dirs() {
        eprintln!(
            "atomic-chat-kde: failed to initialize portable directories in {}: {err}",
            root.display()
        );
        return None;
    }

    // Preserve the host's real environment before redirecting XDG paths.
    for (live_key, saved_key) in PORTABLE_HOST_ENV_PAIRS {
        snapshot_host_env(live_key, saved_key);
    }

    let home_dir = std::env::var_os("HOME").map(PathBuf::from);
    let host_config_dir = host_env_value("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .or_else(|| home_dir.as_ref().map(|h| h.join(".config")));
    let host_data_home = host_env_value("XDG_DATA_HOME").map(PathBuf::from);

    if let Some(ref host_cfg) = host_config_dir {
        bridge_kde_theme_configs(host_cfg, &layout.xdg_config);
    }

    let data_dirs = merged_xdg_data_dirs(
        host_data_home.as_deref(),
        home_dir.as_deref(),
        host_env_value("XDG_DATA_DIRS")
            .as_deref()
            .map(OsStr::new),
    );

    std::env::set_var(PORTABLE_ROOT_ENV, &layout.root);
    if std::env::var_os(PROFILE_DIR_ENV).is_none() {
        std::env::set_var(PROFILE_DIR_ENV, &layout.profile);
    }
    std::env::set_var("XDG_CONFIG_HOME", &layout.xdg_config);
    std::env::set_var("XDG_DATA_HOME", &layout.xdg_data);
    std::env::set_var("XDG_CACHE_HOME", &layout.xdg_cache);
    std::env::set_var("XDG_STATE_HOME", &layout.xdg_state);
    std::env::set_var("XDG_DATA_DIRS", data_dirs);
    std::env::set_var("GST_REGISTRY_1_0", &layout.gst_registry);
    std::env::set_var("__GL_SHADER_DISK_CACHE_PATH", &layout.nvidia_shader_cache);
    std::env::set_var("MESA_SHADER_CACHE_DIR", &layout.mesa_shader_cache);

    // If the user moved the entire portable folder to a new path, automatically
    // rebase `settings.json`'s `data_folder` so models & chats stay intact.
    let settings_file = layout.profile.join("settings.json");
    rebase_moved_portable_data_folder(&settings_file, &layout.data);

    Some(layout)
}

#[cfg(not(target_os = "linux"))]
pub fn bootstrap_portable_env() -> Option<PortableLayout> {
    None
}

/// If a portable folder was relocated on disk, `settings.json` may still record
/// the previous `<old_root>/profile/data` path. When the stored path does not
/// exist and ends with `profile/data` while `current_data_dir` exists, update
/// `settings.json` in place so the install stays seamlessly relocatable.
pub fn rebase_moved_portable_data_folder(settings_file: &Path, current_data_dir: &Path) -> bool {
    if !settings_file.is_file() || !current_data_dir.is_dir() {
        return false;
    }
    let Ok(content) = fs::read_to_string(settings_file) else {
        return false;
    };
    let Ok(mut value) = serde_json::from_str::<serde_json::Value>(&content) else {
        return false;
    };
    let Some(stored_str) = value.get("data_folder").and_then(|v| v.as_str()) else {
        return false;
    };
    let stored = PathBuf::from(stored_str);
    if stored == current_data_dir || stored.exists() {
        return false;
    }

    let ends_with_profile_data = stored
        .file_name()
        .is_some_and(|n| n == "data")
        && stored
            .parent()
            .and_then(|p| p.file_name())
            .is_some_and(|n| n == "profile");
    if !ends_with_profile_data {
        return false;
    }

    value["data_folder"] = serde_json::Value::String(current_data_dir.to_string_lossy().into_owned());
    let Ok(serialized) = serde_json::to_string(&value) else {
        return false;
    };
    fs::write(settings_file, serialized).is_ok()
}

/// Compute the `(key, Option<OsString>)` adjustments needed to restore the host
/// environment for a child process spawned outside Atomic Chat's sandbox.
#[cfg(any(target_os = "linux", test))]
fn host_env_restorations_from<F>(mut lookup: F) -> Vec<(&'static str, Option<OsString>)>
where
    F: FnMut(&str) -> Option<OsString>,
{
    let mut actions = Vec::new();
    let mut saw_saved = false;

    for &(live_key, saved_key) in PORTABLE_HOST_ENV_PAIRS {
        if let Some(saved) = lookup(saved_key) {
            saw_saved = true;
            if saved == OsStr::new(UNSET_SENTINEL) || saved.is_empty() {
                actions.push((live_key, None));
            } else {
                actions.push((live_key, Some(saved)));
            }
            actions.push((saved_key, None));
        }
    }

    if saw_saved || lookup(PORTABLE_ROOT_ENV).is_some() {
        actions.push((PORTABLE_ROOT_ENV, None));
        actions.push((PROFILE_DIR_ENV, None));
    }

    actions
}

/// Restore the user's real host XDG/cache environment on a `std::process::Command`
/// intended to launch a host application (e.g. `xdg-open`, Dolphin, terminal, editor).
pub fn restore_host_env_std(command: &mut std::process::Command) {
    #[cfg(target_os = "linux")]
    {
        for (key, value) in host_env_restorations_from(|k| std::env::var_os(k)) {
            match value {
                Some(v) => {
                    command.env(key, v);
                }
                None => {
                    command.env_remove(key);
                }
            }
        }
    }
    #[cfg(not(target_os = "linux"))]
    let _ = command;
}

/// Restore the user's real host XDG/cache environment on a `tokio::process::Command`.
pub fn restore_host_env_tokio(command: &mut tokio::process::Command) {
    #[cfg(target_os = "linux")]
    {
        for (key, value) in host_env_restorations_from(|k| std::env::var_os(k)) {
            match value {
                Some(v) => {
                    command.env(key, v);
                }
                None => {
                    command.env_remove(key);
                }
            }
        }
    }
    #[cfg(not(target_os = "linux"))]
    let _ = command;
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    #[test]
    fn detects_marker_in_parent_install_root_for_bin_layout() {
        let root = tempfile::tempdir().unwrap();
        let bin_dir = root.path().join("bin");
        fs::create_dir_all(&bin_dir).unwrap();
        let exe = bin_dir.join("Atomic-Chat");
        fs::write(&exe, b"").unwrap();

        assert_eq!(detect_portable_root_from(None, Some(&exe)), None);

        fs::write(root.path().join(PORTABLE_MARKER), b"").unwrap();
        assert_eq!(
            detect_portable_root_from(None, Some(&exe)),
            Some(root.path().to_path_buf())
        );
    }

    #[test]
    fn detects_marker_directly_beside_executable() {
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("Atomic-Chat");
        fs::write(&exe, b"").unwrap();
        fs::write(dir.path().join(PORTABLE_MARKER), b"").unwrap();

        assert_eq!(
            detect_portable_root_from(None, Some(&exe)),
            Some(dir.path().to_path_buf())
        );
    }

    #[test]
    fn rejects_relative_or_parent_traversal_env_override() {
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("Atomic-Chat");

        assert_eq!(
            detect_portable_root_from(Some(OsString::from("relative/path")), Some(&exe)),
            None
        );
        assert_eq!(
            detect_portable_root_from(Some(OsString::from("/tmp/../etc")), Some(&exe)),
            None
        );
        assert_eq!(
            detect_portable_root_from(Some(dir.path().as_os_str().to_os_string()), Some(&exe)),
            Some(dir.path().to_path_buf())
        );
    }

    #[test]
    fn layout_keeps_all_paths_strictly_inside_root() {
        let root = tempfile::tempdir().unwrap();
        let layout = PortableLayout::from_root(root.path());
        layout.ensure_dirs().unwrap();

        for path in [
            &layout.profile,
            &layout.data,
            &layout.webview,
            &layout.xdg_config,
            &layout.xdg_data,
            &layout.xdg_cache,
            &layout.xdg_state,
            &layout.nvidia_shader_cache,
            &layout.mesa_shader_cache,
        ] {
            assert!(path.starts_with(root.path()), "{} escaped root", path.display());
            assert!(path.is_dir(), "{} was not created", path.display());
        }
        assert!(layout.gst_registry.starts_with(root.path()));
    }

    #[test]
    fn merges_host_share_into_xdg_data_dirs_without_duplicates() {
        let merged = merged_xdg_data_dirs(
            Some(Path::new("/home/alice/.local/share")),
            Some(Path::new("/home/alice")),
            Some(OsStr::new("/usr/local/share:/usr/share:/home/alice/.local/share")),
        );
        let dirs: Vec<PathBuf> = std::env::split_paths(&merged).collect();
        assert_eq!(
            dirs,
            vec![
                PathBuf::from("/home/alice/.local/share"),
                PathBuf::from("/usr/local/share"),
                PathBuf::from("/usr/share"),
            ]
        );
    }

    #[cfg(unix)]
    #[test]
    fn bridges_existing_kde_theme_configs_without_touching_missing_ones() {
        let host_cfg = tempfile::tempdir().unwrap();
        let portable_cfg = tempfile::tempdir().unwrap();
        fs::write(host_cfg.path().join("kdeglobals"), b"[General]\n").unwrap();

        bridge_kde_theme_configs(host_cfg.path(), portable_cfg.path());

        assert_eq!(
            fs::read_link(portable_cfg.path().join("kdeglobals")).unwrap(),
            host_cfg.path().join("kdeglobals")
        );
        assert!(!portable_cfg.path().join("Trolltech.conf").exists());
    }

    #[cfg(unix)]
    #[test]
    fn composes_gtk3_theme_bridge_with_compact_titlebar_and_migrates_old_symlink() {
        let host_cfg = tempfile::tempdir().unwrap();
        let portable_cfg = tempfile::tempdir().unwrap();
        let host_gtk3 = host_cfg.path().join("gtk-3.0");
        fs::create_dir_all(&host_gtk3).unwrap();
        fs::write(host_gtk3.join("settings.ini"), b"[Settings]\n").unwrap();
        fs::write(host_gtk3.join("colors.css"), b"@define-color bg #222;\n").unwrap();
        fs::write(host_gtk3.join("gtk.css"), b"@import 'colors.css';\n").unwrap();

        // Simulate legacy directory symlink from an earlier launch.
        std::os::unix::fs::symlink(&host_gtk3, portable_cfg.path().join("gtk-3.0")).unwrap();

        setup_gtk3_theme_bridge(Some(host_cfg.path()), portable_cfg.path(), Some(24));

        let dst_gtk3 = portable_cfg.path().join("gtk-3.0");
        assert!(dst_gtk3.is_dir());
        assert!(!fs::symlink_metadata(&dst_gtk3).unwrap().file_type().is_symlink());
        assert_eq!(
            fs::read_link(dst_gtk3.join("settings.ini")).unwrap(),
            host_gtk3.join("settings.ini")
        );
        assert_eq!(
            fs::read_link(dst_gtk3.join("colors.css")).unwrap(),
            host_gtk3.join("colors.css")
        );
        let css = fs::read_to_string(dst_gtk3.join("gtk.css")).unwrap();
        assert!(css.contains("@import url(\"file://"), "{css}");
        assert!(css.contains("min-height: 24px;"), "{css}");
    }

    #[test]
    fn rebases_settings_data_folder_after_portable_folder_is_moved() {
        let moved = tempfile::tempdir().unwrap();
        let layout = PortableLayout::from_root(moved.path());
        layout.ensure_dirs().unwrap();
        let settings = layout.profile.join("settings.json");
        fs::write(
            &settings,
            r#"{"data_folder":"/nonexistent/old-install/profile/data","quick_ask":false}"#,
        )
        .unwrap();

        assert!(rebase_moved_portable_data_folder(&settings, &layout.data));
        let updated: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&settings).unwrap()).unwrap();
        assert_eq!(
            updated["data_folder"].as_str(),
            Some(layout.data.to_string_lossy().as_ref())
        );
        // Second call is a no-op because data_folder now matches.
        assert!(!rebase_moved_portable_data_folder(&settings, &layout.data));
    }

    #[test]
    fn host_env_restoration_unsets_originally_missing_vars_and_restores_saved_ones() {
        let env: HashMap<&str, OsString> = HashMap::from([
            ("ATOMIC_CHAT_HOST_XDG_CONFIG_HOME", OsString::from("/home/u/.config")),
            ("ATOMIC_CHAT_HOST_XDG_CACHE_HOME", OsString::from(UNSET_SENTINEL)),
            ("ATOMIC_CHAT_PORTABLE_ROOT", OsString::from("/opt/portable")),
        ]);

        let actions: HashMap<&str, Option<OsString>> =
            host_env_restorations_from(|k| env.get(k).cloned())
                .into_iter()
                .collect();

        assert_eq!(
            actions.get("XDG_CONFIG_HOME"),
            Some(&Some(OsString::from("/home/u/.config")))
        );
        assert_eq!(actions.get("XDG_CACHE_HOME"), Some(&None));
        assert_eq!(actions.get("ATOMIC_CHAT_PORTABLE_ROOT"), Some(&None));
        assert_eq!(actions.get("ATOMIC_CHAT_PROFILE_DIR"), Some(&None));
    }
}
