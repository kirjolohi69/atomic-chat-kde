# Atomic Chat KDE

A personal, streamlined desktop AI chat client optimized for **KDE Plasma 6 on Wayland** (targeted for CachyOS / Arch Linux + NVIDIA) with **single-folder portable containment** and an **Ollama + Cloud-only** model workflow.

All bundled local inference engines (`llama.cpp`, Atomic Engine, MLX, local image/video/audio generators, and local model downloads) are stripped out so the app stays lightweight, fast to build, and focused on chatting with your own **Ollama** daemon and **Cloud API** providers.

---

## Features

### Ollama & Cloud Providers Only
- **First-class Ollama integration** — pre-configured for `http://localhost:11434/v1` under **Models → Ollama & Endpoints**; start your system Ollama service whenever you want local models, refresh the model list, and chat.
- **Cloud providers & custom endpoints** — connect OpenAI, Anthropic, Google Gemini, OpenRouter, xAI, Groq, Mistral, ChatGPT subscription, or any custom OpenAI-compatible URL.
- **Clean, distraction-free UI** — Local Models Hub, Downloads, Inference Engines, Images/Video/Audio tabs, and the Server rail tab are removed.

### Native KDE Plasma 6 / Wayland Integration
- **Native KWin Breeze titlebar (SSD)** — uses `tauri 2.12.5` / `tao 0.37.3` (`tauri-apps/tao#1218`) so KWin draws the genuine Breeze Server-Side Decoration frame, app icon, buttons, borders, and shadows on Wayland.
- **Proper Wayland app identity** — sets GLib `prgname` to `chat.atomic.app` before GTK initializes so KWin matches the Task Manager and titlebar icon cleanly.
- **GPU DMA-BUF & graphics profiles** — keeps hardware WebKitGTK DMA-BUF compositing enabled by default on AMD/Intel and explicit-sync NVIDIA drivers (`>= 555`), with instant fallback profiles (`--graphics=auto|gpu|safe|software|x11`) and per-install settings in `kde.env`.
- **KDE desktop polish** — native Dolphin file pickers (`GTK_USE_PORTAL=1`), XDG Portal dark/light theme sync, KDE StatusNotifierItem system tray (`ATOMIC_KDE_TRAY=1`, `ATOMIC_KDE_CLOSE_TO_TRAY=1`), Wayland-safe window state, and `wl-copy` / KDE Klipper clipboard support.

### Single-Folder Self-Contained Install
No AppImage, no FUSE, and no scattered files in `~/.config`, `~/.local`, or `~/.cache`. When `atomic-chat-portable` is present in the install directory, the binary enforces containment natively before GTK/WebKitGTK initializes:

```text
<install-dir>/
├── atomic-chat-kde              # Launcher (--graphics=..., --diagnose, --desktop-install)
├── desktop-integration.sh       # Optional KDE Application Launcher (.desktop) installer
├── kde.env                      # Per-install graphics/tray overrides (preserved on upgrade)
├── atomic-chat-portable         # Marker activating native Rust single-folder containment
├── bin/                         # Native binary + sidecars
├── lib/Atomic Chat/             # Bundled resources & chat/RAG extensions (no local LLM engines)
├── share/icons/hicolor/...      # App icons
└── profile/                     # 100% of chats, settings, webview state, XDG & shader caches
```

- Host KDE theme configs (`kdeglobals`, `gtk-3.0`, `fontconfig`) are bridged read-only so Breeze Dark, fonts, and cursors match your desktop without writing back to `~`.
- External apps opened from Atomic Chat (`xdg-open`, Dolphin, browsers, editors) receive your real host `XDG_*` environment.
- Moving the folder automatically rebases paths on next launch; re-running the installer upgrades binaries in place without touching `profile/` or `kde.env`.

### `x86-64-v4` & RAM-Aware Native Builds
`scripts/install-kde-portable.sh` auto-detects CPU ISA (`x86-64-v4` / AVX-512 on supported CPUs like Intel Core i7-11700K), selects `mold` when installed, and scales Cargo/Node build memory automatically (`thin` LTO + 4 jobs on `<= 24 GiB` RAM, `fat` LTO + all cores on `> 24 GiB` RAM).

---

## Quick Start (CachyOS / Arch Linux)

### 1. Build & Install into a Single Folder

```bash
git clone https://github.com/kirjolohi69/atomic-chat-kde.git
cd atomic-chat-kde

# Optional: inspect detected CPU ISA (x86-64-v4), linker, and RAM profile
./scripts/install-kde-portable.sh --print-build-env

# First run: installs CachyOS/Arch build & KDE runtime dependencies, compiles
# natively for x86-64-v4, and installs everything into one folder:
./scripts/install-kde-portable.sh --install-deps ~/Apps/atomic-chat-kde
```

*(Re-run `./scripts/install-kde-portable.sh ~/Apps/atomic-chat-kde` anytime to upgrade in place while preserving `profile/` and `kde.env`.)*

### 2. Launch

```bash
~/Apps/atomic-chat-kde/atomic-chat-kde
```

Useful launch flags:

```bash
~/Apps/atomic-chat-kde/atomic-chat-kde --diagnose       # Print KDE / Wayland / NVIDIA / WebKitGTK diagnostics
~/Apps/atomic-chat-kde/atomic-chat-kde --graphics=gpu   # Force native Wayland + GPU DMA-BUF
~/Apps/atomic-chat-kde/atomic-chat-kde --graphics=safe  # Fallback without DMA-BUF if a driver update glitches
~/Apps/atomic-chat-kde/atomic-chat-kde --quit-on-close  # Quit instead of hiding to the KDE tray
```

### 3. Optional KDE Application Launcher Entry

Adds a single `.desktop` entry pointing at your portable folder (for Kickoff, KRunner, and Task Manager icon matching):

```bash
~/Apps/atomic-chat-kde/desktop-integration.sh install
# Remove cleanly later (leaves your install folder untouched):
~/Apps/atomic-chat-kde/desktop-integration.sh uninstall
```

### 4. Using Ollama & Cloud Models
1. **Ollama:** Start your system Ollama service (`systemctl start ollama` or `ollama serve`), open **Models → Ollama & Endpoints**, click **Ollama**, and refresh models (default `http://localhost:11434/v1`). Vision capabilities and live context length (including `OLLAMA_CONTEXT_LENGTH`) are auto-detected via Ollama's `/api/show` and `/api/ps`.
2. **Cloud providers:** Open **Models → Cloud providers**, pick any provider (OpenAI, Anthropic, Gemini, OpenRouter, etc.), and paste your API key. Manual and automatic chat history compaction work on both Ollama and Cloud threads.

---

## Android APK (Cloud Models + Custom Endpoints)

The repository also builds a streamlined **Android `arm64-v8a` APK** (`chat.atomic.android`, Android 7.0+ / API 24+) focused on Cloud API providers and Custom Endpoints (with no bundled local inference engines).

- **Download from GitHub Actions:** Every push to `main` (or manual dispatch of **Build Android APK**) uploads a signed `atomic-chat-android-arm64.apk` artifact under the repository's **Actions** tab.
- **Build locally:** Requires JDK 21, Android SDK + NDK (`28.2.13676358`), Rust (`aarch64-linux-android`), and Node/Yarn 4:

```bash
./scripts/build-android-apk.sh dist/atomic-chat-android-arm64.apk
```

---

## License

Licensed under the [Apache License 2.0](LICENSE). Derived from the Apache-2.0 open-source Atomic Chat / Jan codebase and extensively customized for personal KDE Plasma 6 Wayland and Android Cloud use.
