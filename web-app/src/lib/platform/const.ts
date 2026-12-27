/**
 * Platform Feature Configuration
 * Centralized feature flags for different platforms
 */

import { PlatformFeature } from './types'
import { isPlatformTauri, isPlatformIOS, isPlatformAndroid } from './utils'

/**
 * Platform Features Configuration
 * Centralized feature flags for different platforms
 */
export const PlatformFeatures: Record<PlatformFeature, boolean> = {
  // Hardware monitoring and GPU usage
  [PlatformFeature.HARDWARE_MONITORING]:
    isPlatformTauri() && !isPlatformIOS() && !isPlatformAndroid(),

  // Local model inference (disabled: Ollama + Cloud mode)
  [PlatformFeature.LOCAL_INFERENCE]: false,

  // Internal Rust proxy required to route Ollama and Cloud chat completions
  [PlatformFeature.LOCAL_API_SERVER]:
    isPlatformTauri() && !isPlatformIOS() && !isPlatformAndroid(),

  // Hub/model downloads (disabled: Ollama + Cloud mode)
  [PlatformFeature.MODEL_HUB]: false,

  // System integrations (logs, file explorer, etc.)
  [PlatformFeature.SYSTEM_INTEGRATIONS]:
    isPlatformTauri() && !isPlatformIOS() && !isPlatformAndroid(),

  // HTTPS proxy
  [PlatformFeature.HTTPS_PROXY]:
    isPlatformTauri() && !isPlatformIOS() && !isPlatformAndroid(),

  // Default model providers (OpenAI, Anthropic, etc.) - disabled for web-only Jan builds
  [PlatformFeature.DEFAULT_PROVIDERS]: isPlatformTauri(),

  // Projects management
  [PlatformFeature.PROJECTS]:
    isPlatformTauri() && !isPlatformIOS() && !isPlatformAndroid(),

  // Analytics and telemetry - disabled for web
  [PlatformFeature.ANALYTICS]:
    isPlatformTauri() && !isPlatformIOS() && !isPlatformAndroid(),

  // Web-specific automatic model selection from jan provider - enabled for web only
  [PlatformFeature.WEB_AUTO_MODEL_SELECTION]: !isPlatformTauri(),

  // Model provider settings page management - disabled for web only
  [PlatformFeature.MODEL_PROVIDER_SETTINGS]: isPlatformTauri(),

  // Auto-enable MCP tool permissions - enabled for web platform
  [PlatformFeature.MCP_AUTO_APPROVE_TOOLS]: !isPlatformTauri(),

  // MCP servers settings page - disabled for web
  [PlatformFeature.MCP_SERVERS_SETTINGS]:
    isPlatformTauri() && !isPlatformIOS() && !isPlatformAndroid(),

  // Extensions settings page - disabled for web
  [PlatformFeature.EXTENSIONS_SETTINGS]: isPlatformTauri(),

  // Assistant functionality - disabled for web
  [PlatformFeature.ASSISTANTS]: isPlatformTauri(),

  // Shortcut
  [PlatformFeature.SHORTCUT]: !isPlatformIOS() && !isPlatformAndroid(),

  // File attachments/RAG UI and tooling - desktop platforms only
  [PlatformFeature.FILE_ATTACHMENTS]:
    isPlatformTauri() && !isPlatformIOS() && !isPlatformAndroid(),

  // Voice input / dictation (disabled: requires bundled local whisper binary)
  [PlatformFeature.VOICE_INPUT]: false,

  // ChatGPT subscription sign-in — see PlatformFeature.CHATGPT_SUBSCRIPTION.
  [PlatformFeature.CHATGPT_SUBSCRIPTION]:
    isPlatformTauri() && !isPlatformIOS() && !isPlatformAndroid(),

  // Local image/video generation (disabled: requires bundled local sd-server)
  [PlatformFeature.MEDIA_GENERATION]: false,

  // Local audio generation (disabled: requires bundled local audio engine)
  [PlatformFeature.AUDIO_GENERATION]: false,

  // Public Remote access through the bundled cloudflared tunnel. Cloudflare
  // publishes no Windows arm64 build, so that bundle ships without it.
  [PlatformFeature.REMOTE_ACCESS]:
    isPlatformTauri() &&
    !isPlatformIOS() &&
    !isPlatformAndroid() &&
    !(IS_WINDOWS && IS_ARM64),

  // Only gates the `llamacpp` provider where it is listed; it is never
  // registered on mobile or web in the first place. The Windows and Linux
  // arm64 bundles ship without the TurboQuant engine.
  [PlatformFeature.TURBOQUANT_ENGINE]: !((IS_WINDOWS || IS_LINUX) && IS_ARM64),

  // Commands and scripts from chat — desktop platforms only.
  [PlatformFeature.CHAT_EXEC]:
    isPlatformTauri() && !isPlatformIOS() && !isPlatformAndroid(),

  // Atomic Chat account sign-in and remote access — desktop only, release
  // builds included (ADR 2026-11-24-turn-the-account-on-in-release-builds).
  [PlatformFeature.ACCOUNTS]:
    isPlatformTauri() && !isPlatformIOS() && !isPlatformAndroid(),
}
