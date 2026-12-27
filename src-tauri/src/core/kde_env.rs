//! KDE Plasma 6, Wayland, NVIDIA, and WebKitGTK runtime optimizations.
//!
//! Upstream Atomic Chat unconditionally forces `WEBKIT_DISABLE_DMABUF_RENDERER=1`
//! on every Linux install to accommodate older AppImage libraries and pre-555
//! NVIDIA drivers. On modern rolling distributions such as CachyOS running
//! KDE Plasma 6 on Wayland with explicit-sync NVIDIA drivers (>= 555) and a
//! native system WebKitGTK build, forcing DMA-BUF off degrades scrolling and
//! animation smoothness while leaving native Wayland / KDE portal defaults
//! unconfigured.
//!
//! This module:
//! - Loads optional per-install overrides from `<portable_root>/kde.env`
//!   without clobbering explicit command-line environment variables.
//! - Applies a predictable graphics profile (`ATOMIC_KDE_GRAPHICS_MODE`):
//!   `auto` (default), `gpu`, `safe`, `software`, or `x11`.
//! - Enables native Wayland (`GDK_BACKEND=wayland,x11`) for crisp fractional
//!   scaling under KWin and native KDE file dialogs (`GTK_USE_PORTAL=1`).
//! - Optionally applies a scoped Fontconfig rule rejecting `*COLRv1*` emoji
//!   fonts (`ATOMIC_KDE_REJECT_COLRV1_EMOJI=1`) to guard against WebKitGTK/Skia
//!   COLRv1 bounds crashes on rolling distros.
//! - Exposes runtime switches for KDE system tray, close-to-tray behavior,
//!   Wayland window-state flags, and software-mode CSS blur reduction.

use std::fs;
use std::path::{Path, PathBuf};

/// Optional environment file inside a portable install folder.
pub const KDE_ENV_FILE_NAME: &str = "kde.env";

/// Graphics profile selector: `auto | gpu | safe | software | x11`.
pub const GRAPHICS_MODE_ENV: &str = "ATOMIC_KDE_GRAPHICS_MODE";

/// Runtime switch for the KDE StatusNotifierItem system tray (`1`/`0`).
pub const TRAY_ENV: &str = "ATOMIC_KDE_TRAY";

/// Runtime switch controlling whether closing the window hides to tray (`1`/`0`).
pub const CLOSE_TO_TRAY_ENV: &str = "ATOMIC_KDE_CLOSE_TO_TRAY";

/// Runtime switch to disable heavy CSS `backdrop-filter: blur(...)` in WebKitGTK.
/// When unset, defaults to enabled whenever DMA-BUF or compositing is disabled.
pub const REDUCE_BLUR_ENV: &str = "ATOMIC_KDE_REDUCE_BLUR";

/// Opt-in Fontconfig guard rejecting `*COLRv1*` emoji fonts (upstream issue #545).
pub const REJECT_COLRV1_ENV: &str = "ATOMIC_KDE_REJECT_COLRV1_EMOJI";

/// Runtime switch to slim down tao's 46px GNOME-style Wayland `GtkHeaderBar`
/// to match KDE Plasma Breeze's slim native titlebar height (`1`/`0`, default `1`).
pub const COMPACT_TITLEBAR_ENV: &str = "ATOMIC_KDE_COMPACT_TITLEBAR";

/// Custom compact titlebar height in pixels (`18..=48`, default `24`).
pub const TITLEBAR_HEIGHT_ENV: &str = "ATOMIC_KDE_TITLEBAR_HEIGHT";
pub const DEFAULT_COMPACT_TITLEBAR_HEIGHT_PX: u32 = 24;

/// Minimum NVIDIA driver major version with Wayland explicit sync support
/// (`linux-drm-syncobj-v1` + KWin 6.1+ + WebKitGTK DMA-BUF stability).
pub const NVIDIA_EXPLICIT_SYNC_MIN_MAJOR: u32 = 555;

/// Injection script applied on Linux when WebKitGTK runs without full GPU
/// DMA-BUF compositing (or when `ATOMIC_KDE_REDUCE_BLUR=1`). Heavy 24–32 px
/// CSS `backdrop-filter` blurs drop software/SHM WebKitGTK scrolling to single-
/// digit FPS; disabling only `backdrop-filter` keeps the UI crisp and smooth
/// without touching upstream React components.
pub const REDUCE_BLUR_INIT_SCRIPT: &str = r#"(function () {
  var id = 'atomic-kde-reduce-blur';
  function install() {
    if (document.getElementById(id)) return;
    var style = document.createElement('style');
    style.id = id;
    style.textContent = '*, *::before, *::after { -webkit-backdrop-filter: none !important; backdrop-filter: none !important; }';
    (document.head || document.documentElement).appendChild(style);
  }
  if (document.head || document.documentElement) install();
  document.addEventListener('DOMContentLoaded', install, { once: true });
})();"#;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GraphicsMode {
    Auto,
    Gpu,
    Safe,
    Software,
    X11,
}

impl GraphicsMode {
    pub fn parse(raw: Option<&str>) -> Self {
        match raw
            .map(|s| s.trim().to_ascii_lowercase())
            .as_deref()
        {
            Some("gpu" | "wayland-gpu" | "dmabuf" | "hw") => Self::Gpu,
            Some("safe" | "wayland-safe" | "no-dmabuf") => Self::Safe,
            Some("software" | "sw" | "cpu") => Self::Software,
            Some("x11" | "xwayland") => Self::X11,
            _ => Self::Auto,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Gpu => "gpu",
            Self::Safe => "safe",
            Self::Software => "software",
            Self::X11 => "x11",
        }
    }
}

/// Snapshot of the host Linux desktop / GPU environment used to compute the
/// graphics plan cleanly without touching global env vars during tests.
#[derive(Debug, Clone, Default)]
pub struct LinuxGraphicsEnv {
    pub mode: Option<String>,
    pub is_wayland: bool,
    pub is_kde: bool,
    pub is_hyprland: bool,
    pub is_appimage: bool,
    pub has_nvidia: bool,
    pub nvidia_major: Option<u32>,
    pub has_gdk_backend: bool,
    pub has_gtk_use_portal: bool,
    pub has_disable_dmabuf: bool,
    pub has_disable_compositing: bool,
}

/// Environment variables to set before GTK/WebKitGTK initializes.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct GraphicsPlan {
    pub gdk_backend: Option<&'static str>,
    pub gtk_use_portal: Option<&'static str>,
    pub webkit_disable_dmabuf: Option<&'static str>,
    pub webkit_disable_compositing: Option<&'static str>,
}

/// Parse key/value pairs from a `kde.env` file. Supports comments (`#`),
/// blank lines, optional `export ` prefix, and matching single/double quotes.
pub fn parse_env_file(contents: &str) -> Vec<(String, String)> {
    let mut pairs = Vec::new();
    for raw_line in contents.lines() {
        let mut line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if let Some(stripped) = line.strip_prefix("export ") {
            line = stripped.trim_start();
        }
        let Some((raw_key, raw_val)) = line.split_once('=') else {
            continue;
        };
        let key = raw_key.trim();
        if key.is_empty()
            || !key
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_')
        {
            continue;
        }
        let mut val = raw_val.trim();
        if val.len() >= 2
            && ((val.starts_with('"') && val.ends_with('"'))
                || (val.starts_with('\'') && val.ends_with('\'')))
        {
            val = &val[1..val.len() - 1];
        }
        pairs.push((key.to_string(), val.to_string()));
    }
    pairs
}

/// Load `<root>/kde.env` into the process environment without overwriting
/// variables that the caller already set explicitly.
#[cfg(target_os = "linux")]
pub fn load_kde_env_file(root: &Path) {
    let path = root.join(KDE_ENV_FILE_NAME);
    let Ok(contents) = fs::read_to_string(&path) else {
        return;
    };
    for (key, value) in parse_env_file(&contents) {
        if std::env::var_os(&key).is_none() && !value.is_empty() {
            std::env::set_var(key, value);
        }
    }
}

/// Parse the NVIDIA driver major version from `/sys/module/nvidia/version`
/// (e.g. `"570.124.04\n"`) or `/proc/driver/nvidia/version`.
pub fn parse_nvidia_major_version(text: &str) -> Option<u32> {
    // `/sys/module/nvidia/version` starts directly with `570.124.04`.
    let trimmed = text.trim();
    if let Some(first) = trimmed.split('.').next() {
        if let Ok(major) = first.parse::<u32>() {
            return Some(major);
        }
    }
    // `/proc/driver/nvidia/version` contains `Kernel Module  570.124.04 ...`.
    for token in trimmed.split_whitespace() {
        let mut parts = token.split('.');
        if let (Some(a), Some(b)) = (parts.next(), parts.next()) {
            if a.len() >= 3
                && a.chars().all(|c| c.is_ascii_digit())
                && !b.is_empty()
                && b.chars().all(|c| c.is_ascii_digit())
            {
                if let Ok(major) = a.parse::<u32>() {
                    return Some(major);
                }
            }
        }
    }
    None
}

#[cfg(target_os = "linux")]
fn detect_nvidia_driver() -> (bool, Option<u32>) {
    for path in ["/sys/module/nvidia/version", "/proc/driver/nvidia/version"] {
        if let Ok(content) = fs::read_to_string(path) {
            return (true, parse_nvidia_major_version(&content));
        }
    }
    if Path::new("/sys/module/nvidia").exists() || Path::new("/dev/nvidiactl").exists() {
        return (true, None);
    }
    (false, None)
}

/// Compute the Linux/Wayland/NVIDIA/KDE graphics plan from an environment snapshot.
pub fn plan_linux_graphics(env: &LinuxGraphicsEnv) -> GraphicsPlan {
    let mut plan = GraphicsPlan::default();
    let mode = GraphicsMode::parse(env.mode.as_deref());

    if env.is_kde && !env.has_gtk_use_portal {
        plan.gtk_use_portal = Some("1");
    }

    match mode {
        GraphicsMode::Gpu => {
            if env.is_wayland && !env.has_gdk_backend {
                plan.gdk_backend = Some("wayland,x11");
            }
            // Intentionally keep DMA-BUF and compositing enabled.
        }
        GraphicsMode::Safe => {
            if env.is_wayland && !env.has_gdk_backend {
                plan.gdk_backend = Some("wayland,x11");
            }
            if !env.has_disable_dmabuf {
                plan.webkit_disable_dmabuf = Some("1");
            }
        }
        GraphicsMode::Software => {
            if env.is_wayland && !env.has_gdk_backend {
                plan.gdk_backend = Some("wayland,x11");
            }
            if !env.has_disable_dmabuf {
                plan.webkit_disable_dmabuf = Some("1");
            }
            if !env.has_disable_compositing {
                plan.webkit_disable_compositing = Some("1");
            }
        }
        GraphicsMode::X11 => {
            if !env.has_gdk_backend {
                plan.gdk_backend = Some("x11");
            }
            if !env.has_disable_dmabuf {
                plan.webkit_disable_dmabuf = Some("1");
            }
        }
        GraphicsMode::Auto => {
            if env.is_wayland && !env.has_gdk_backend {
                plan.gdk_backend = Some("wayland,x11");
            }

            if env.is_appimage {
                // Keep upstream's conservative AppImage defaults because bundled
                // libraries can lag behind rolling host Mesa/NVIDIA stacks.
                if !env.has_disable_dmabuf {
                    plan.webkit_disable_dmabuf = Some("1");
                }
                if env.is_hyprland && !env.has_disable_compositing {
                    plan.webkit_disable_compositing = Some("1");
                }
            } else if env.has_nvidia {
                // Native build on NVIDIA: enable full DMA-BUF GPU acceleration
                // on explicit-sync drivers (>= 555); fall back to safe mode on
                // older or undetectable driver versions.
                let supports_explicit_sync = env
                    .nvidia_major
                    .is_some_and(|major| major >= NVIDIA_EXPLICIT_SYNC_MIN_MAJOR);
                if !supports_explicit_sync && !env.has_disable_dmabuf {
                    plan.webkit_disable_dmabuf = Some("1");
                }
            }
            // Native build on AMD/Intel Mesa: keep full GPU DMA-BUF enabled.
        }
    }

    plan
}

fn parse_bool_env(value: Option<&str>) -> Option<bool> {
    match value.map(|v| v.trim().to_ascii_lowercase()).as_deref() {
        Some("1" | "true" | "yes" | "on") => Some(true),
        Some("0" | "false" | "no" | "off") => Some(false),
        _ => None,
    }
}

/// True when running inside a Wayland session on Linux.
pub fn is_wayland_session() -> bool {
    #[cfg(target_os = "linux")]
    {
        let has_display = std::env::var_os("WAYLAND_DISPLAY").is_some_and(|v| !v.is_empty());
        let session_wayland = std::env::var("XDG_SESSION_TYPE")
            .ok()
            .is_some_and(|v| v.eq_ignore_ascii_case("wayland"));
        let forced_x11 = std::env::var("GDK_BACKEND")
            .ok()
            .is_some_and(|v| v.trim().eq_ignore_ascii_case("x11"));
        (has_display || session_wayland) && !forced_x11
    }
    #[cfg(not(target_os = "linux"))]
    {
        false
    }
}

/// True when the current desktop session is KDE Plasma.
#[cfg(target_os = "linux")]
pub fn is_kde_session() -> bool {
    let kde_full = std::env::var("KDE_FULL_SESSION")
        .ok()
        .is_some_and(|v| v.eq_ignore_ascii_case("true") || v == "1");
    let desktop_kde = std::env::var("XDG_CURRENT_DESKTOP")
        .ok()
        .is_some_and(|v| v.to_ascii_uppercase().contains("KDE"));
    kde_full || desktop_kde
}

/// Whether the Linux system tray icon should be created.
pub fn tray_enabled() -> bool {
    if let Some(explicit) = parse_bool_env(std::env::var(TRAY_ENV).ok().as_deref()) {
        return explicit;
    }
    if option_env!("ENABLE_SYSTEM_TRAY_ICON").unwrap_or("false") == "true" {
        return true;
    }
    #[cfg(target_os = "linux")]
    {
        crate::core::portable::is_portable_mode() && is_kde_session()
    }
    #[cfg(not(target_os = "linux"))]
    {
        false
    }
}

/// Whether clicking the window close button should hide to the KDE tray (when
/// a tray icon is present) instead of exiting immediately.
pub fn close_to_tray_enabled() -> bool {
    parse_bool_env(std::env::var(CLOSE_TO_TRAY_ENV).ok().as_deref()).unwrap_or(true)
}

/// Whether WebKitGTK should suppress heavy CSS `backdrop-filter: blur(...)`
/// rules to prevent choppy software-composited scrolling.
pub fn should_reduce_blur() -> bool {
    #[cfg(target_os = "linux")]
    {
        if let Some(explicit) = parse_bool_env(std::env::var(REDUCE_BLUR_ENV).ok().as_deref()) {
            return explicit;
        }
        let dmabuf_disabled =
            parse_bool_env(std::env::var("WEBKIT_DISABLE_DMABUF_RENDERER").ok().as_deref())
                .unwrap_or(false);
        let compositing_disabled =
            parse_bool_env(std::env::var("WEBKIT_DISABLE_COMPOSITING_MODE").ok().as_deref())
                .unwrap_or(false);
        dmabuf_disabled || compositing_disabled
    }
    #[cfg(not(target_os = "linux"))]
    {
        false
    }
}

/// Whether to slim down tao's Wayland `GtkHeaderBar` to match KDE Plasma
/// Breeze's slim native titlebar height (default `true`).
pub fn compact_titlebar_enabled() -> bool {
    parse_bool_env(std::env::var(COMPACT_TITLEBAR_ENV).ok().as_deref()).unwrap_or(true)
}

/// Desired compact titlebar height in pixels (`None` when compact titlebar is disabled).
pub fn compact_titlebar_height() -> Option<u32> {
    if !compact_titlebar_enabled() {
        return None;
    }
    let height = std::env::var(TITLEBAR_HEIGHT_ENV)
        .ok()
        .and_then(|v| v.trim().parse::<u32>().ok())
        .unwrap_or(DEFAULT_COMPACT_TITLEBAR_HEIGHT_PX);
    Some(height.clamp(18, 48))
}

/// Set GLib's `prgname` to the bundle identifier (`chat.atomic.app`) BEFORE
/// `tao`/`gtk::init()` starts.
///
/// `tao` calls `gtk::init()` before `gtk::Application::new(Some(app_id), ...)`,
/// which lets GLib initialize `prgname` from `argv[0]` (`Atomic-Chat`). GTK3's
/// Wayland backend passes `g_get_prgname()` to `xdg_toplevel_set_app_id()`, so
/// KWin failed to match `chat.atomic.app.desktop` and showed the generic
/// Wayland "W" icon in the Plasma Task Manager. Setting `prgname` up front
/// fixes both Wayland `xdg_toplevel.app_id` and X11 `WM_CLASS`.
#[cfg(target_os = "linux")]
pub fn configure_wayland_app_identity() {
    extern "C" {
        fn g_set_prgname(prgname: *const std::ffi::c_char);
        fn g_set_application_name(application_name: *const std::ffi::c_char);
    }
    // SAFETY: static NUL-terminated C strings passed to GLib on the main thread
    // before GTK initializes.
    unsafe {
        g_set_prgname(c"chat.atomic.app".as_ptr());
        g_set_application_name(c"Atomic Chat".as_ptr());
    }
}

/// Create a scoped Fontconfig file rejecting `*COLRv1*` emoji fonts if opted in.
#[cfg(target_os = "linux")]
fn maybe_enable_colrv1_guard(config_root: Option<&Path>) {
    if !parse_bool_env(std::env::var(REJECT_COLRV1_ENV).ok().as_deref()).unwrap_or(false) {
        return;
    }
    if std::env::var_os("FONTCONFIG_FILE").is_some() {
        return;
    }
    let dir = config_root
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("XDG_CONFIG_HOME").map(PathBuf::from));
    let Some(dir) = dir else {
        return;
    };
    let conf_path = dir.join("atomic-chat-no-colrv1.conf");
    let xml = r#"<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">
<fontconfig>
  <include ignore_missing="yes">/etc/fonts/fonts.conf</include>
  <selectfont>
    <rejectfont>
      <glob>*COLRv1*</glob>
    </rejectfont>
  </selectfont>
</fontconfig>
"#;
    if fs::create_dir_all(&dir).is_ok() && fs::write(&conf_path, xml).is_ok() {
        std::env::set_var("FONTCONFIG_FILE", conf_path);
    }
}

/// Configure Linux/KDE/Wayland/NVIDIA environment variables before GTK starts.
///
/// Must be called early in `main()` right after `portable::bootstrap_portable_env()`.
#[cfg(target_os = "linux")]
pub fn configure_linux_graphics(portable_layout: Option<&crate::core::portable::PortableLayout>) {
    if let Some(layout) = portable_layout {
        load_kde_env_file(&layout.root);
    } else if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            load_kde_env_file(parent);
            if let Some(grandparent) = parent.parent() {
                load_kde_env_file(grandparent);
            }
        }
    }

    configure_wayland_app_identity();

    if let Some(layout) = portable_layout {
        let host_cfg = crate::core::portable::host_config_dir();
        crate::core::portable::setup_gtk3_theme_bridge(
            host_cfg.as_deref(),
            &layout.xdg_config,
            compact_titlebar_height(),
        );
    }

    let (has_nvidia, nvidia_major) = detect_nvidia_driver();
    let is_wayland = std::env::var_os("WAYLAND_DISPLAY").is_some_and(|v| !v.is_empty())
        || std::env::var("XDG_SESSION_TYPE")
            .ok()
            .is_some_and(|v| v.eq_ignore_ascii_case("wayland"));

    let snapshot = LinuxGraphicsEnv {
        mode: std::env::var(GRAPHICS_MODE_ENV).ok(),
        is_wayland,
        is_kde: is_kde_session(),
        is_hyprland: std::env::var_os("HYPRLAND_INSTANCE_SIGNATURE").is_some(),
        is_appimage: std::env::var_os("APPIMAGE").is_some(),
        has_nvidia,
        nvidia_major,
        has_gdk_backend: std::env::var_os("GDK_BACKEND").is_some(),
        has_gtk_use_portal: std::env::var_os("GTK_USE_PORTAL").is_some(),
        has_disable_dmabuf: std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_some(),
        has_disable_compositing: std::env::var_os("WEBKIT_DISABLE_COMPOSITING_MODE").is_some(),
    };

    let plan = plan_linux_graphics(&snapshot);
    if let Some(val) = plan.gdk_backend {
        std::env::set_var("GDK_BACKEND", val);
    }
    if let Some(val) = plan.gtk_use_portal {
        std::env::set_var("GTK_USE_PORTAL", val);
    }
    if let Some(val) = plan.webkit_disable_dmabuf {
        std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", val);
    }
    if let Some(val) = plan.webkit_disable_compositing {
        std::env::set_var("WEBKIT_DISABLE_COMPOSITING_MODE", val);
    }

    maybe_enable_colrv1_guard(portable_layout.map(|l| l.xdg_config.as_path()));
}

#[cfg(not(target_os = "linux"))]
pub fn configure_linux_graphics(_portable_layout: Option<&crate::core::portable::PortableLayout>) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_kde_env_file_with_comments_quotes_and_exports() {
        let raw = r#"
# Comment line
ATOMIC_KDE_GRAPHICS_MODE=gpu
export ATOMIC_KDE_TRAY="1"
ATOMIC_KDE_CLOSE_TO_TRAY='0'
INVALID KEY=123
EMPTY_VAL=
"#;
        let parsed = parse_env_file(raw);
        assert_eq!(
            parsed,
            vec![
                ("ATOMIC_KDE_GRAPHICS_MODE".to_string(), "gpu".to_string()),
                ("ATOMIC_KDE_TRAY".to_string(), "1".to_string()),
                ("ATOMIC_KDE_CLOSE_TO_TRAY".to_string(), "0".to_string()),
                ("EMPTY_VAL".to_string(), "".to_string()),
            ]
        );
    }

    #[test]
    fn parses_nvidia_major_version_from_sysfs_and_proc() {
        assert_eq!(parse_nvidia_major_version("570.124.04\n"), Some(570));
        assert_eq!(parse_nvidia_major_version("555.58.02"), Some(555));
        assert_eq!(
            parse_nvidia_major_version(
                "NVRM version: NVIDIA UNIX Open Kernel Module for x86_64  565.77  Release Build"
            ),
            Some(565)
        );
        assert_eq!(parse_nvidia_major_version("not a version"), None);
    }

    #[test]
    fn auto_mode_enables_gpu_dmabuf_on_modern_nvidia_kde_wayland_native_build() {
        let plan = plan_linux_graphics(&LinuxGraphicsEnv {
            is_wayland: true,
            is_kde: true,
            has_nvidia: true,
            nvidia_major: Some(570),
            ..Default::default()
        });
        assert_eq!(plan.gdk_backend, Some("wayland,x11"));
        assert_eq!(plan.gtk_use_portal, Some("1"));
        assert_eq!(plan.webkit_disable_dmabuf, None);
        assert_eq!(plan.webkit_disable_compositing, None);
    }

    #[test]
    fn auto_mode_falls_back_to_no_dmabuf_on_legacy_nvidia_driver() {
        let plan = plan_linux_graphics(&LinuxGraphicsEnv {
            is_wayland: true,
            is_kde: true,
            has_nvidia: true,
            nvidia_major: Some(550),
            ..Default::default()
        });
        assert_eq!(plan.gdk_backend, Some("wayland,x11"));
        assert_eq!(plan.webkit_disable_dmabuf, Some("1"));
        assert_eq!(plan.webkit_disable_compositing, None);
    }

    #[test]
    fn auto_mode_keeps_appimage_conservative_and_hyprland_software_compositing() {
        let plan = plan_linux_graphics(&LinuxGraphicsEnv {
            is_wayland: true,
            is_appimage: true,
            is_hyprland: true,
            ..Default::default()
        });
        assert_eq!(plan.webkit_disable_dmabuf, Some("1"));
        assert_eq!(plan.webkit_disable_compositing, Some("1"));
    }

    #[test]
    fn explicit_modes_override_auto_detection() {
        let safe = plan_linux_graphics(&LinuxGraphicsEnv {
            mode: Some("safe".into()),
            is_wayland: true,
            is_kde: true,
            has_nvidia: true,
            nvidia_major: Some(575),
            ..Default::default()
        });
        assert_eq!(safe.gdk_backend, Some("wayland,x11"));
        assert_eq!(safe.webkit_disable_dmabuf, Some("1"));
        assert_eq!(safe.webkit_disable_compositing, None);

        let sw = plan_linux_graphics(&LinuxGraphicsEnv {
            mode: Some("software".into()),
            is_wayland: true,
            ..Default::default()
        });
        assert_eq!(sw.webkit_disable_dmabuf, Some("1"));
        assert_eq!(sw.webkit_disable_compositing, Some("1"));

        let x11 = plan_linux_graphics(&LinuxGraphicsEnv {
            mode: Some("x11".into()),
            is_wayland: true,
            ..Default::default()
        });
        assert_eq!(x11.gdk_backend, Some("x11"));
        assert_eq!(x11.webkit_disable_dmabuf, Some("1"));
    }

    #[test]
    fn respects_explicit_user_env_vars() {
        let plan = plan_linux_graphics(&LinuxGraphicsEnv {
            mode: Some("software".into()),
            is_wayland: true,
            is_kde: true,
            has_gdk_backend: true,
            has_gtk_use_portal: true,
            has_disable_dmabuf: true,
            has_disable_compositing: true,
            ..Default::default()
        });
        assert_eq!(plan, GraphicsPlan::default());
    }
}
