---
date: 2026-12-28
title: "Build a Cloud-focused Android arm64-v8a APK from the Tauri v2 mobile target"
---

# 2026-12-28 — Build a Cloud-focused Android arm64-v8a APK from the Tauri v2 mobile target

- **Context:** A companion Android app is needed for chatting with Cloud API providers (and later remote Ollama / custom endpoints) without bundling local inference engines. The repository already includes Tauri v2 mobile scaffolding (`--features mobile`, `src-tauri/tauri.android.conf.json`, `capabilities/mobile.json`, and `MobileCoreService`), but several desktop-only crates and config gaps prevented `aarch64-linux-android` release APKs from compiling or connecting to the in-process Rust proxy.
- **Decision:**
  1. Change Android package ID in `src-tauri/tauri.android.conf.json` from legacy `jan.ai.app` to `chat.atomic.android` (installing cleanly side-by-side with any Play Store build), define `app.windows` (`label: "main"`) and an Android-compatible CSP (base `tauri.conf.json` omits `app.windows` since desktop OS configs supply their own, which previously left Android with `"windows": []` and no WebView), pass `IS_TAURI=true IS_ANDROID=true` in `beforeBuildCommand`, and drop `resources/pre-install/**/*` since `MobileCoreService` pre-bundles `@janhq/conversational-extension`.
  2. Move desktop-only `rfd` and `tauri-plugin-atomic-audio` into `[target.'cfg(not(any(target_os = "android", target_os = "ios")))'.dependencies]` in `src-tauri/Cargo.toml`, move `once_cell` to shared `[dependencies]`, lazily initialize the mobile SQLite pool in `src-tauri/src/core/threads/db.rs` so early WebView `list_threads` calls never race startup, guard desktop-only MCP/skills/workspace setup in `lib.rs`, and add mobile `#[cfg]` shims.
  3. Tailor Android frontend defaults (`isPlatformAndroid()`) to open **Cloud providers** first, hide the loopback `http://localhost:11434/v1` Ollama entry unless pointed at a remote URL or custom endpoint, keep **Custom Endpoint** available, and harden `ExtensionProvider`, `DataProvider`, and `GlobalEventHandler` so mobile skips desktop-only startup calls and never stalls on non-fatal errors.
  4. Add `scripts/build-android-apk.sh` (which sets `manifestPlaceholders["usesCleartextTraffic"] = "true"`, configures Android 15/16 edge-to-edge safe-area + IME insets in `MainActivity.kt` and `adjustResize` in `AndroidManifest.xml`, compiles `aarch64-linux-android`, zipaligns, signs, and verifies `assets/tauri.conf.json` contains the `"main"` window) and `.github/workflows/build-android.yml` to build and publish `atomic-chat-android-arm64.apk` automatically to the `android-latest` GitHub Release.
- **Consequences:** Single-command reproducible `arm64-v8a` Android APKs (~66 MB) with full Cloud provider support, SQLite thread persistence, client-side Cloud chat compaction, and proper Android 15/16 safe-area handling on Pixel devices, with zero regressions to the KDE Plasma 6 desktop build.
- **Owner:** @kirjolohi69
- **Links:** `src-tauri/tauri.android.conf.json`, `src-tauri/Cargo.toml`, `src-tauri/src/core/threads/db.rs`, `scripts/build-android-apk.sh`, `.github/workflows/build-android.yml`, `README.md`
