#!/usr/bin/env bash
set -euo pipefail

# Build a signed, sideload-ready Android arm64-v8a APK for Atomic Chat
# (Cloud models + Custom Endpoints; no bundled local inference engines).
#
# Usage:
#   ./scripts/build-android-apk.sh [output.apk]
#
# Optional environment variables:
#   ANDROID_HOME            Android SDK directory (auto-detected if unset)
#   NDK_HOME                Android NDK directory (latest under $ANDROID_HOME/ndk if unset)
#   JAVA_HOME               JDK 17 or 21 directory (auto-detected if unset)
#   ANDROID_KEYSTORE_PATH   Path to JKS/PKCS12 keystore for signing
#   ANDROID_KEYSTORE_PASS   Keystore password (default: atomic-chat-android for auto-generated dev keystore)
#   ANDROID_KEY_ALIAS       Key alias (default: atomic-chat)
#   ANDROID_KEY_PASS        Key password (defaults to ANDROID_KEYSTORE_PASS)
#   ATOMIC_ANDROID_DEBUG    Set to 1 to build a debug APK instead of release

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
OUT_APK="${1:-$REPO_ROOT/dist/atomic-chat-android-arm64.apk}"
DEBUG_BUILD="${ATOMIC_ANDROID_DEBUG:-0}"

die() {
  echo "ERROR: $*" >&2
  exit 1
}

log() {
  echo "==> $*"
}

resolve_java_home() {
  if [ -n "${JAVA_HOME:-}" ] && [ -x "$JAVA_HOME/bin/java" ]; then
    return
  fi
  local candidate
  for candidate in \
    /usr/lib/jvm/java-21-openjdk-amd64 \
    /usr/lib/jvm/java-21-openjdk \
    /usr/lib/jvm/java-17-openjdk-amd64 \
    /usr/lib/jvm/java-17-openjdk \
    /usr/lib/jvm/default-runtime; do
    if [ -x "$candidate/bin/java" ]; then
      export JAVA_HOME="$candidate"
      return
    fi
  done
  if command -v java >/dev/null 2>&1; then
    local java_bin java_dir
    java_bin="$(readlink -f "$(command -v java)")"
    java_dir="$(dirname "$(dirname "$java_bin")")"
    export JAVA_HOME="$java_dir"
    return
  fi
  die "JDK 17 or 21 not found. Install OpenJDK 21 and set JAVA_HOME."
}

resolve_android_sdk() {
  if [ -z "${ANDROID_HOME:-}" ]; then
    local candidate
    for candidate in \
      "${ANDROID_SDK_ROOT:-}" \
      /opt/android-sdk \
      "$HOME/Android/Sdk" \
      "$HOME/Library/Android/sdk"; do
      if [ -n "$candidate" ] && [ -d "$candidate" ]; then
        export ANDROID_HOME="$candidate"
        break
      fi
    done
  fi
  if [ -z "${ANDROID_HOME:-}" ] || [ ! -d "$ANDROID_HOME" ]; then
    die "Android SDK not found. Set ANDROID_HOME."
  fi
  export ANDROID_SDK_ROOT="$ANDROID_HOME"

  if [ -z "${NDK_HOME:-}" ]; then
    if [ -n "${ANDROID_NDK_ROOT:-}" ] && [ -d "$ANDROID_NDK_ROOT" ]; then
      export NDK_HOME="$ANDROID_NDK_ROOT"
    elif [ -d "$ANDROID_HOME/ndk" ]; then
      local latest_ndk
      latest_ndk="$(find "$ANDROID_HOME/ndk" -mindepth 1 -maxdepth 1 -type d | sort -V | tail -n 1)"
      if [ -n "$latest_ndk" ]; then
        export NDK_HOME="$latest_ndk"
      fi
    fi
  fi
  if [ -z "${NDK_HOME:-}" ] || [ ! -d "$NDK_HOME" ]; then
    die "Android NDK not found under $ANDROID_HOME/ndk. Install one via sdkmanager (e.g. 'ndk;28.2.13676358')."
  fi
  export ANDROID_NDK_ROOT="$NDK_HOME"
}

resolve_build_tools() {
  local bt_dir
  bt_dir="$(find "$ANDROID_HOME/build-tools" -mindepth 1 -maxdepth 1 -type d | sort -V | tail -n 1)"
  [ -n "$bt_dir" ] || die "Android SDK build-tools not found under $ANDROID_HOME/build-tools."
  BUILD_TOOLS_DIR="$bt_dir"
  [ -x "$BUILD_TOOLS_DIR/zipalign" ] || die "zipalign not found in $BUILD_TOOLS_DIR"
  [ -x "$BUILD_TOOLS_DIR/apksigner" ] || die "apksigner not found in $BUILD_TOOLS_DIR"
}

TMP_YARN_DIR=""
cleanup() {
  if [ -n "$TMP_YARN_DIR" ] && [ -d "$TMP_YARN_DIR" ]; then
    rm -rf "$TMP_YARN_DIR"
  fi
}
trap cleanup EXIT

ensure_yarn4() {
  if command -v yarn >/dev/null 2>&1; then
    local yv
    yv="$(yarn --version 2>/dev/null || true)"
    if [[ "$yv" == 4.* ]]; then
      return
    fi
  fi
  command -v corepack >/dev/null 2>&1 || die "Yarn 4 or corepack is required."
  TMP_YARN_DIR="$(mktemp -d)"
  corepack enable --install-directory "$TMP_YARN_DIR"
  export PATH="$TMP_YARN_DIR:$PATH"
}

ensure_android_host_patches() {
  local android_app="$REPO_ROOT/src-tauri/gen/android/app"
  local gradle_file="$android_app/build.gradle.kts"
  local manifest_file="$android_app/src/main/AndroidManifest.xml"
  local main_activity="$android_app/src/main/java/chat/atomic/android/MainActivity.kt"
  local light_theme="$android_app/src/main/res/values/themes.xml"
  local dark_theme="$android_app/src/main/res/values-night/themes.xml"

  # Allow the in-process Rust loopback proxy (http://127.0.0.1:1337) and
  # optional LAN/Tailscale Ollama HTTP endpoints inside Android release builds.
  if [ -f "$gradle_file" ] && grep -q 'manifestPlaceholders\["usesCleartextTraffic"\] = "false"' "$gradle_file"; then
    python3 - "$gradle_file" <<'PY'
import sys
from pathlib import Path

path = Path(sys.argv[1])
text = path.read_text(encoding="utf-8")
updated = text.replace(
    'manifestPlaceholders["usesCleartextTraffic"] = "false"',
    'manifestPlaceholders["usesCleartextTraffic"] = "true"',
    1,
)
path.write_text(updated, encoding="utf-8")
PY
    log "Enabled usesCleartextTraffic=true for release builds in app/build.gradle.kts"
  fi

  # Ensure the soft keyboard resizes the WebView instead of covering the chat composer.
  if [ -f "$manifest_file" ] && ! grep -q 'android:windowSoftInputMode=' "$manifest_file"; then
    python3 - "$manifest_file" <<'PY'
import sys
from pathlib import Path

path = Path(sys.argv[1])
text = path.read_text(encoding="utf-8")
updated = text.replace(
    'android:name=".MainActivity"',
    'android:name=".MainActivity"\n            android:windowSoftInputMode="adjustResize"',
    1,
)
path.write_text(updated, encoding="utf-8")
PY
    log "Enabled android:windowSoftInputMode=adjustResize in AndroidManifest.xml"
  fi

  # Android 15/16 (API 35/36, e.g. Pixel 9a) enforces edge-to-edge rendering.
  # Apply systemBars + displayCutout + IME insets to the content root and
  # consume them so fixed web headers/composers stay inside safe areas without
  # overlapping the status bar, camera cutout, gesture pill, or keyboard.
  if [ -d "$(dirname "$main_activity")" ]; then
    cat >"$main_activity" <<'KT'
package chat.atomic.android

import android.os.Bundle
import android.view.View
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)

    val contentView = findViewById<View>(android.R.id.content)
    ViewCompat.setOnApplyWindowInsetsListener(contentView) { view, windowInsets ->
      val insets = windowInsets.getInsets(
        WindowInsetsCompat.Type.systemBars() or
          WindowInsetsCompat.Type.displayCutout() or
          WindowInsetsCompat.Type.ime()
      )
      view.setPadding(insets.left, insets.top, insets.right, insets.bottom)
      WindowInsetsCompat.CONSUMED
    }
    ViewCompat.requestApplyInsets(contentView)
  }
}
KT
    log "Configured Android safe-area and IME insets in MainActivity.kt"
  fi

  # Match native Android window background to Atomic Chat light/dark surfaces.
  if [ -f "$light_theme" ]; then
    cat >"$light_theme" <<'XML'
<resources xmlns:tools="http://schemas.android.com/tools">
    <style name="Theme.atomic_chat" parent="Theme.MaterialComponents.DayNight.NoActionBar">
        <item name="android:windowBackground">#FFF8F8F8</item>
    </style>
</resources>
XML
  fi
  if [ -f "$dark_theme" ]; then
    cat >"$dark_theme" <<'XML'
<resources xmlns:tools="http://schemas.android.com/tools">
    <style name="Theme.atomic_chat" parent="Theme.MaterialComponents.DayNight.NoActionBar">
        <item name="android:windowBackground">#FF1C1C1E</item>
    </style>
</resources>
XML
  fi
}

verify_apk_tauri_config() {
  local apk_path="$1"
  python3 - "$apk_path" <<'PY'
import json
import sys
import zipfile

apk = sys.argv[1]
with zipfile.ZipFile(apk, "r") as zf:
    raw = zf.read("assets/tauri.conf.json").decode("utf-8")
cfg = json.loads(raw)
windows = cfg.get("app", {}).get("windows", [])
if not isinstance(windows, list) or not any(
    isinstance(w, dict) and w.get("label") == "main" for w in windows
):
    raise SystemExit(
        f"ERROR: {apk} assets/tauri.conf.json is missing app.windows[label='main']: {windows!r}"
    )
print(f"Verified APK window config: {len(windows)} window(s), main present.")
PY
}

main() {
  cd "$REPO_ROOT"

  resolve_java_home
  resolve_android_sdk
  resolve_build_tools
  ensure_yarn4

  local host_tag="linux-x86_64"
  if [ "$(uname -s)" = "Darwin" ]; then
    host_tag="darwin-x86_64"
  fi
  local toolchain="$NDK_HOME/toolchains/llvm/prebuilt/$host_tag/bin"
  [ -d "$toolchain" ] || die "NDK LLVM toolchain not found at $toolchain"

  if ! rustup target list --installed | grep -qx 'aarch64-linux-android'; then
    log "Installing Rust target aarch64-linux-android..."
    rustup target add aarch64-linux-android
  fi

  export CC_aarch64_linux_android="$toolchain/aarch64-linux-android24-clang"
  export CXX_aarch64_linux_android="$toolchain/aarch64-linux-android24-clang++"
  export AR_aarch64_linux_android="$toolchain/llvm-ar"
  export RANLIB_aarch64_linux_android="$toolchain/llvm-ranlib"
  export CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER="$toolchain/aarch64-linux-android24-clang"
  export CARGO_PROFILE_RELEASE_LTO="${CARGO_PROFILE_RELEASE_LTO:-thin}"
  export CARGO_PROFILE_RELEASE_CODEGEN_UNITS="${CARGO_PROFILE_RELEASE_CODEGEN_UNITS:-4}"
  export CARGO_PROFILE_RELEASE_DEBUG="${CARGO_PROFILE_RELEASE_DEBUG:-0}"
  export CARGO_PROFILE_RELEASE_SPLIT_DEBUGINFO="${CARGO_PROFILE_RELEASE_SPLIT_DEBUGINFO:-off}"
  export PATH="$JAVA_HOME/bin:$ANDROID_HOME/platform-tools:$BUILD_TOOLS_DIR:$toolchain:$PATH"

  log "Android environment:"
  echo "  JAVA_HOME   = $JAVA_HOME"
  echo "  ANDROID_HOME= $ANDROID_HOME"
  echo "  NDK_HOME    = $NDK_HOME"
  echo "  BUILD_TOOLS = $BUILD_TOOLS_DIR"

  if [ ! -d "$REPO_ROOT/node_modules" ]; then
    log "Installing JS dependencies..."
    yarn install --immutable
  fi

  if [ ! -f "$REPO_ROOT/core/dist/index.js" ]; then
    log "Building @janhq/core..."
    yarn build:core
  fi

  log "Staging minimal mobile resources..."
  mkdir -p "$REPO_ROOT/src-tauri/resources/agent-skills"
  cp -f "$REPO_ROOT/LICENSE" "$REPO_ROOT/src-tauri/resources/LICENSE"

  if [ ! -d "$REPO_ROOT/src-tauri/gen/android" ]; then
    log "Initializing Tauri Android Gradle project..."
    IS_TAURI=true IS_ANDROID=true yarn tauri android init --ci --skip-targets-install
  fi

  ensure_android_host_patches

  log "Generating Android launcher icons..."
  yarn tauri icon "$REPO_ROOT/src-tauri/icons/icon.png" >/dev/null 2>&1 || true

  local tauri_args=(
    android build
    --apk
    --target aarch64
    --features mobile
    --ci
  )
  if [ "$DEBUG_BUILD" = "1" ]; then
    tauri_args+=(--debug)
  fi

  log "Building Android APK (arm64-v8a)..."
  IS_TAURI=true IS_ANDROID=true TAURI_ENV_PLATFORM=android yarn tauri "${tauri_args[@]}"

  local apk_root="$REPO_ROOT/src-tauri/gen/android/app/build/outputs/apk"
  local built_apk=""
  if [ "$DEBUG_BUILD" = "1" ]; then
    built_apk="$(find "$apk_root" -type f -name '*arm64*debug*.apk' -o -name '*universal*debug*.apk' | head -n 1)"
  else
    built_apk="$(find "$apk_root" -type f \( -name '*arm64*release*.apk' -o -name '*universal*release*.apk' \) | sort | head -n 1)"
  fi
  if [ -z "$built_apk" ] || [ ! -f "$built_apk" ]; then
    die "Could not locate built APK under $apk_root"
  fi
  log "Located raw APK: $built_apk"

  mkdir -p "$(dirname "$OUT_APK")"
  local aligned_apk="${OUT_APK}.aligned.tmp"
  rm -f "$aligned_apk" "$OUT_APK" "${OUT_APK}.idsig"

  if [ "$DEBUG_BUILD" = "1" ]; then
    cp -f "$built_apk" "$OUT_APK"
  else
    local keystore="${ANDROID_KEYSTORE_PATH:-${XDG_DATA_HOME:-$HOME/.local/share}/atomic-chat-android/atomic-chat-android.keystore}"
    local ks_pass="${ANDROID_KEYSTORE_PASS:-atomic-chat-android}"
    local key_alias="${ANDROID_KEY_ALIAS:-atomic-chat}"
    local key_pass="${ANDROID_KEY_PASS:-$ks_pass}"

    if [ ! -f "$keystore" ]; then
      log "Generating self-signed Android sideload keystore at $keystore..."
      mkdir -p "$(dirname "$keystore")"
      keytool -genkeypair \
        -v \
        -keystore "$keystore" \
        -storetype PKCS12 \
        -keyalg RSA \
        -keysize 2048 \
        -validity 10000 \
        -alias "$key_alias" \
        -storepass "$ks_pass" \
        -keypass "$key_pass" \
        -dname "CN=Atomic Chat Android, OU=Personal, O=Atomic Chat KDE, L=Local, ST=Local, C=FI" >/dev/null 2>&1
    fi

    log "Zipaligning and signing APK..."
    "$BUILD_TOOLS_DIR/zipalign" -p -f 4 "$built_apk" "$aligned_apk"
    "$BUILD_TOOLS_DIR/apksigner" sign \
      --ks "$keystore" \
      --ks-key-alias "$key_alias" \
      --ks-pass "pass:$ks_pass" \
      --key-pass "pass:$key_pass" \
      --out "$OUT_APK" \
      "$aligned_apk"
    rm -f "$aligned_apk" "${OUT_APK}.idsig"
  fi

  log "Verifying APK signature and embedded Tauri config..."
  "$BUILD_TOOLS_DIR/apksigner" verify --print-certs "$OUT_APK"
  verify_apk_tauri_config "$OUT_APK"

  local size_h sha
  size_h="$(du -h "$OUT_APK" | awk '{print $1}')"
  sha="$(sha256sum "$OUT_APK" | awk '{print $1}')"
  echo ""
  echo "Android APK ready:"
  echo "  File   : $OUT_APK"
  echo "  Size   : $size_h"
  echo "  SHA256 : $sha"
  echo "  App ID : chat.atomic.android"
}

main "$@"
