---
date: 2026-12-28
title: "Build a Cloud-focused Android arm64-v8a APK from the Tauri v2 mobile target"
---

# 2026-12-28 — Build a Cloud-focused Android arm64-v8a APK from the Tauri v2 mobile target

- **Context:** A companion Android app is needed for chatting with Cloud API providers (and later remote Ollama / custom endpoints) without bundling local inference engines. The repository already includes Tauri v2 mobile scaffolding (`--features mobile`, `src-tauri/tauri.android.conf.json`, `capabilities/mobile.json`, and `MobileCoreService`), but several desktop-only crates and config gaps prevented `aarch64-linux-android` release APKs from compiling or connecting to the in-process Rust proxy.
- **Decision:**
  1. Change Android package ID in `src-tauri/tauri.android.conf.json` from legacy `jan.ai.app` to `chat.atomic.android` (installing cleanly side-by-side with any Play Store build), pass `IS_TAURI=true IS_ANDROID=true` in `beforeBuildCommand` (and honor `IS_ANDROID=true` in `web-app/vite.config.ts`), and drop `resources/pre-install/**/*` since `MobileCoreService` pre-bundles `@janhq/conversational-extension`.
  2. Move desktop-only `rfd` and `tauri-plugin-atomic-audio` into `[target.'cfg(not(any(target_os = "android", target_os = "ios")))'.dependencies]` in `src-tauri/Cargo.toml`, move `once_cell` to shared `[dependencies]`, and add mobile `#[cfg]` guards/shims for `atomic_core::splash_write`, `CoreEnv`, `open_dialog`/`save_dialog`, `window.unminimize()`, and `paths.desktop_dir()`.
  3. Tailor Android frontend defaults (`isPlatformAndroid()`) to open **Cloud providers** first, hide the loopback `http://localhost:11434/v1` Ollama entry unless pointed at a remote URL or custom endpoint, and keep **Custom Endpoint** available for remote connections.
  4. Add `scripts/build-android-apk.sh` (which sets `manifestPlaceholders["usesCleartextTraffic"] = "true"` in `app/build.gradle.kts` so Android WebView can talk to the loopback Rust proxy `http://127.0.0.1:1337`, compiles `aarch64-linux-android`, zipaligns, and signs the APK) and `.github/workflows/build-android.yml` to build and upload the signed APK artifact automatically.
- **Consequences:** Single-command reproducible `arm64-v8a` Android APKs (~66 MB) with full Cloud provider support, SQLite thread persistence, and client-side Cloud chat compaction, with zero regressions to the KDE Plasma 6 desktop build.
- **Owner:** @kirjolohi69
- **Links:** `src-tauri/tauri.android.conf.json`, `src-tauri/Cargo.toml`, `scripts/build-android-apk.sh`, `.github/workflows/build-android.yml`, `README.md`
