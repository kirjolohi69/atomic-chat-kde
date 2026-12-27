---
date: 2026-12-27
title: "Restrict Atomic Chat KDE to external Ollama and Cloud providers only"
---

# 2026-12-27 — Restrict Atomic Chat KDE to external Ollama and Cloud providers only

- **Context:** This personal KDE Plasma 6 build is used exclusively with a separately managed system Ollama daemon and Cloud API providers. Bundling in-process inference engines (`llama.cpp`, Atomic Engine, MLX, local diffusion/audio/whisper runtimes), the Local Models Hub, model downloaders, and the Local API Server UI added unnecessary disk footprint, build time, and UI clutter.
- **Decision:** Disable `LOCAL_INFERENCE`, `MODEL_HUB`, `MEDIA_GENERATION`, `AUDIO_GENERATION`, and `VOICE_INPUT` in `web-app/src/lib/platform/const.ts` while keeping the internal Rust proxy (`LOCAL_API_SERVER`) running silently so `ModelFactory` continues routing Ollama and Cloud completions cleanly. Seed `ollama` (`http://localhost:11434/v1`) directly in `BASELINE_PROVIDERS`, prune local engine providers from `useModelProvider` and `DropdownModelProvider`, hide the Server rail tab and local Hub/Engine/Downloads navigation (redirecting legacy routes to `/endpoints` or `/cloud`), and exclude `llamacpp-backend-upstream` and local engine extension tarballs from `scripts/package-kde-portable.mjs`, `scripts/install-kde-portable.sh`, and `src-tauri/tauri.linux.conf.json`.
- **Consequences:** Much smaller and faster native `x86-64-v4` single-folder builds, zero bundled local inference binaries, and a streamlined KDE chat interface focused strictly on Ollama, custom OpenAI-compatible endpoints, and Cloud providers.
- **Owner:** @kirjolohi69
- **Links:** `web-app/src/lib/platform/const.ts`, `web-app/src/constants/providers.ts`, `web-app/src/services/providers/tauri.ts`, `web-app/src/components/left-sidebar/`, `scripts/package-kde-portable.mjs`, `README.md`
