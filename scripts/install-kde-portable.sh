#!/usr/bin/env bash
# Native CachyOS / Arch Linux build & single-folder installer for Atomic Chat KDE.
#
# Builds the Tauri binary natively against up-to-date system WebKitGTK/GTK3/Qt
# libraries (no AppImage, no FUSE, no bundled stale libs) with CPU ISA tuning
# (auto-detecting x86-64-v4 / AVX-512 on supported CPUs like i7-11700K) and
# RAM-aware Cargo/Node build limits (safe on 16 GiB RAM, automatically scaling
# up on >= 24 GiB RAM).
#
# Re-running against an existing folder upgrades binaries and resources in place
# while preserving `<install-dir>/profile/` (models, chats, settings) and
# `<install-dir>/kde.env`.
set -euo pipefail

REPO_ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
INSTALL_DIR="${ATOMIC_KDE_INSTALL_DIR:-$HOME/.local/opt/atomic-chat-kde}"
INSTALL_DEPS=0
CHECK_DEPS=0
PRINT_BUILD_ENV=0
SKIP_BUILD=0
FULL_REBUILD=0
WITH_DESKTOP=0
ARCHIVE_PATH=""
MARCH_MODE="${ATOMIC_KDE_MARCH:-auto}"
RAM_PROFILE="${ATOMIC_KDE_RAM_PROFILE:-auto}"
LTO_MODE="${ATOMIC_KDE_LTO:-off}"
JOBS_OVERRIDE="${ATOMIC_KDE_BUILD_JOBS:-}"
STAMP_DIR="$REPO_ROOT/.cache/kde-tools/stamps"

ARCH_PACKAGES=(
  base-devel
  pkgconf
  mold
  webkit2gtk-4.1
  gtk3
  dbus
  libayatana-appindicator
  libsoup3
  openssl
  librsvg
  alsa-lib
  vulkan-icd-loader
  wayland
  gst-plugins-base
  gst-plugins-good
  xdg-desktop-portal-kde
  wl-clipboard
  xdg-utils
  bubblewrap
  nodejs
  python-pillow
  curl
  unzip
  zstd
)

usage() {
  cat <<EOF
Atomic Chat KDE — Native CachyOS / Arch single-folder builder & installer

Usage:
  $(basename "$0") [options] [INSTALL_DIR]

Default INSTALL_DIR:
  $INSTALL_DIR

Options:
  --install-deps       Install required Arch/CachyOS packages via pacman first
  --check-deps         Verify build/runtime dependencies and exit
  --print-build-env    Show resolved CPU ISA (x86-64-v4), linker, and RAM build settings
  --march=TARGET       CPU target: auto (default) | x86-64-v4 | x86-64-v3 | native | x86-64
  --lto=MODE           Rust LTO mode: off (default, fast incremental) | thin | fat
  --low-ram            Force 16 GiB-safe build limits (4 jobs, 4 GiB Node heap)
  --high-ram           Force full-RAM build limits (all cores, 8 GiB Node heap)
  --jobs=N             Override Cargo parallel job count
  --full               Force re-running yarn install, extensions, downloads, and icons
  --skip-build         Skip Yarn/Cargo build; repackage existing target/release binary
  --with-desktop       Also install the optional KDE Application Launcher (.desktop) entry
  --archive FILE       Also create a portable archive (.tar.zst or .tar.gz)
  -h, --help           Show this help message

Examples:
  $(basename "$0") --install-deps ~/atomic-chat-kde
  $(basename "$0") ~/atomic-chat-kde
  $(basename "$0") --lto=thin --full ~/atomic-chat-kde
  $(basename "$0") --print-build-env
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --install-deps)    INSTALL_DEPS=1; shift ;;
    --check-deps)      CHECK_DEPS=1; shift ;;
    --print-build-env) PRINT_BUILD_ENV=1; shift ;;
    --skip-build)      SKIP_BUILD=1; shift ;;
    --full)            FULL_REBUILD=1; shift ;;
    --with-desktop)    WITH_DESKTOP=1; shift ;;
    --low-ram)         RAM_PROFILE="low"; shift ;;
    --high-ram)        RAM_PROFILE="high"; shift ;;
    --lto=*)           LTO_MODE="${1#*=}"; shift ;;
    --lto)
      if [ $# -lt 2 ]; then
        echo "install-kde-portable: --lto requires a value (off|thin|fat)" >&2
        exit 2
      fi
      LTO_MODE="$2"
      shift 2
      ;;
    --march=*)         MARCH_MODE="${1#*=}"; shift ;;
    --march)
      if [ $# -lt 2 ]; then
        echo "install-kde-portable: --march requires a value" >&2
        exit 2
      fi
      MARCH_MODE="$2"
      shift 2
      ;;
    --jobs=*)          JOBS_OVERRIDE="${1#*=}"; shift ;;
    --jobs)
      if [ $# -lt 2 ]; then
        echo "install-kde-portable: --jobs requires a number" >&2
        exit 2
      fi
      JOBS_OVERRIDE="$2"
      shift 2
      ;;
    --archive)
      if [ $# -lt 2 ]; then
        echo "install-kde-portable: --archive requires a file path" >&2
        exit 2
      fi
      ARCHIVE_PATH="$2"
      shift 2
      ;;
    --archive=*)
      ARCHIVE_PATH="${1#*=}"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    -*)
      echo "install-kde-portable: unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
    *)
      INSTALL_DIR="$1"
      shift
      ;;
  esac
done

case "$LTO_MODE" in
  off|thin|fat) ;;
  *)
    echo "install-kde-portable: invalid --lto value '$LTO_MODE' (expected off, thin, or fat)" >&2
    exit 2
    ;;
esac

detect_cpu_march() {
  local arch
  arch="$(uname -m)"
  if [ "$arch" != "x86_64" ]; then
    printf '%s\n' "native"
    return 0
  fi

  local flags=""
  if [ -r /proc/cpuinfo ]; then
    flags="$(grep -m1 '^flags' /proc/cpuinfo 2>/dev/null || true)"
  fi

  # x86-64-v4 requires AVX-512F, AVX-512BW, AVX-512CD, AVX-512DQ, AVX-512VL
  if [[ "$flags" == *" avx512f "* && "$flags" == *" avx512bw "* && "$flags" == *" avx512cd "* && "$flags" == *" avx512dq "* && "$flags" == *" avx512vl "* ]]; then
    printf '%s\n' "x86-64-v4"
  elif [[ "$flags" == *" avx2 "* && "$flags" == *" bmi2 "* && "$flags" == *" fma "* ]]; then
    printf '%s\n' "x86-64-v3"
  else
    printf '%s\n' "x86-64"
  fi
}

detect_total_ram_gib() {
  if [ -r /proc/meminfo ]; then
    awk '/^MemTotal:/ { printf "%d\n", ($2 / 1048576) + 0.5 }' /proc/meminfo
  else
    printf '%s\n' "16"
  fi
}

configure_build_env() {
  local resolved_march
  if [ "$MARCH_MODE" = "auto" ]; then
    resolved_march="$(detect_cpu_march)"
  else
    resolved_march="$MARCH_MODE"
  fi

  local total_ram_gib effective_ram_profile
  total_ram_gib="$(detect_total_ram_gib)"
  if [ "$RAM_PROFILE" = "auto" ]; then
    if [ "$total_ram_gib" -le 24 ]; then
      effective_ram_profile="low"
    else
      effective_ram_profile="high"
    fi
  else
    effective_ram_profile="$RAM_PROFILE"
  fi

  local linker_flag=""
  if command -v mold >/dev/null 2>&1; then
    linker_flag="-C link-arg=-fuse-ld=mold"
  elif command -v lld >/dev/null 2>&1; then
    linker_flag="-C link-arg=-fuse-ld=lld"
  fi

  # Override Cargo's upstream `opt-level = "z"` (size-focused), `debug = 1`,
  # `lto = "fat"`, and `incremental = false` so local CachyOS rebuilds stay
  # fast (~20-40s incremental with mold) while keeping full -O3 + x86-64-v4.
  export CARGO_PROFILE_RELEASE_OPT_LEVEL=3
  export CARGO_PROFILE_RELEASE_DEBUG=0
  export CARGO_PROFILE_RELEASE_SPLIT_DEBUGINFO=off
  export CARGO_PROFILE_RELEASE_LTO="$LTO_MODE"

  if [ "$LTO_MODE" = "off" ]; then
    export CARGO_PROFILE_RELEASE_INCREMENTAL=true
  else
    export CARGO_PROFILE_RELEASE_INCREMENTAL=false
  fi

  if [ "$effective_ram_profile" = "low" ]; then
    if [ "$LTO_MODE" = "fat" ]; then
      export CARGO_PROFILE_RELEASE_CODEGEN_UNITS=1
    elif [ "$LTO_MODE" = "thin" ]; then
      export CARGO_PROFILE_RELEASE_CODEGEN_UNITS=4
    else
      export CARGO_PROFILE_RELEASE_CODEGEN_UNITS=8
    fi
    export CARGO_BUILD_JOBS="${JOBS_OVERRIDE:-4}"
    export NODE_OPTIONS="${NODE_OPTIONS:---max-old-space-size=4096}"
  else
    if [ "$LTO_MODE" = "fat" ]; then
      export CARGO_PROFILE_RELEASE_CODEGEN_UNITS=1
    else
      export CARGO_PROFILE_RELEASE_CODEGEN_UNITS=16
    fi
    export CARGO_BUILD_JOBS="${JOBS_OVERRIDE:-$(nproc 2>/dev/null || echo 8)}"
    export NODE_OPTIONS="${NODE_OPTIONS:---max-old-space-size=8192}"
  fi

  local rust_cpu_flag="-C target-cpu=${resolved_march}"
  export RUSTFLAGS="${RUSTFLAGS:+${RUSTFLAGS} }${rust_cpu_flag}${linker_flag:+ ${linker_flag}}"
  export CFLAGS="-O3 -march=${resolved_march}${CFLAGS:+ ${CFLAGS}}"
  export CXXFLAGS="-O3 -march=${resolved_march}${CXXFLAGS:+ ${CXXFLAGS}}"
  export ATOMIC_KDE_RESOLVED_MARCH="$resolved_march"
  export ATOMIC_KDE_EFFECTIVE_RAM_PROFILE="$effective_ram_profile"
  export ATOMIC_KDE_TOTAL_RAM_GIB="$total_ram_gib"
}

check_deps() {
  local missing=()
  for cmd in cargo rustc node python3 make pkg-config; do
    if ! command -v "$cmd" >/dev/null 2>&1; then
      missing+=("command:$cmd")
    fi
  done
  if command -v pkg-config >/dev/null 2>&1; then
    for pc in webkit2gtk-4.1 gtk+-3.0 dbus-1 libsoup-3.0 openssl; do
      if ! pkg-config --exists "$pc" 2>/dev/null; then
        missing+=("pkgconfig:$pc")
      fi
    done
  fi

  if [ ${#missing[@]} -eq 0 ]; then
    echo "All required build dependencies are present."
    return 0
  fi

  echo "Missing dependencies: ${missing[*]}"
  if command -v pacman >/dev/null 2>&1; then
    echo ""
    echo "On CachyOS / Arch Linux, install them with:"
    echo "  sudo pacman -S --needed ${ARCH_PACKAGES[*]}"
    echo "  # Plus Rust toolchain (if cargo/rustc is missing): sudo pacman -S --needed rustup && rustup default stable"
  fi
  return 1
}

configure_build_env

if [ "$PRINT_BUILD_ENV" -eq 1 ]; then
  cat <<EOF
ATOMIC_KDE_RESOLVED_MARCH=$ATOMIC_KDE_RESOLVED_MARCH
ATOMIC_KDE_TOTAL_RAM_GIB=$ATOMIC_KDE_TOTAL_RAM_GIB
ATOMIC_KDE_EFFECTIVE_RAM_PROFILE=$ATOMIC_KDE_EFFECTIVE_RAM_PROFILE
CARGO_BUILD_JOBS=$CARGO_BUILD_JOBS
CARGO_PROFILE_RELEASE_OPT_LEVEL=$CARGO_PROFILE_RELEASE_OPT_LEVEL
CARGO_PROFILE_RELEASE_LTO=$CARGO_PROFILE_RELEASE_LTO
CARGO_PROFILE_RELEASE_INCREMENTAL=$CARGO_PROFILE_RELEASE_INCREMENTAL
CARGO_PROFILE_RELEASE_CODEGEN_UNITS=$CARGO_PROFILE_RELEASE_CODEGEN_UNITS
CARGO_PROFILE_RELEASE_DEBUG=$CARGO_PROFILE_RELEASE_DEBUG
CARGO_PROFILE_RELEASE_SPLIT_DEBUGINFO=$CARGO_PROFILE_RELEASE_SPLIT_DEBUGINFO
NODE_OPTIONS=$NODE_OPTIONS
RUSTFLAGS=$RUSTFLAGS
CFLAGS=$CFLAGS
CXXFLAGS=$CXXFLAGS
EOF
  exit 0
fi

if [ "$INSTALL_DEPS" -eq 1 ]; then
  if ! command -v pacman >/dev/null 2>&1; then
    echo "install-kde-portable: --install-deps currently supports Arch/CachyOS (pacman)." >&2
    exit 1
  fi
  echo "==> Installing CachyOS / Arch packages..."
  sudo pacman -S --needed "${ARCH_PACKAGES[@]}"
  if ! command -v cargo >/dev/null 2>&1; then
    sudo pacman -S --needed rustup
    rustup default stable
  fi
  # Re-evaluate so newly installed `mold` is picked up immediately.
  unset RUSTFLAGS CFLAGS CXXFLAGS
  configure_build_env
fi

if [ "$CHECK_DEPS" -eq 1 ]; then
  check_deps
  exit $?
fi

check_deps

cd "$REPO_ROOT"

YARN_VERSION="4.5.3"
YARN_RELEASE_URL="https://repo.yarnpkg.com/${YARN_VERSION}/packages/yarnpkg-cli/bin/yarn.js"

bootstrap_yarn() {
  if command -v yarn >/dev/null 2>&1; then
    local current_ver
    current_ver="$(yarn --version 2>/dev/null || true)"
    if [[ "$current_ver" == 4.* ]]; then
      echo "==> Using existing Yarn ${current_ver}"
      return 0
    fi
  fi

  local tools_dir="$REPO_ROOT/.cache/kde-tools"
  local bin_dir="$tools_dir/bin"
  mkdir -p "$bin_dir"

  if command -v corepack >/dev/null 2>&1; then
    echo "==> Bootstrapping Yarn ${YARN_VERSION} via Corepack..."
    corepack enable --install-directory "$bin_dir" >/dev/null 2>&1 || true
    corepack prepare "yarn@${YARN_VERSION}" --activate
    export PATH="$bin_dir:$PATH"
    if command -v yarn >/dev/null 2>&1 && [[ "$(yarn --version 2>/dev/null || true)" == 4.* ]]; then
      return 0
    fi
  fi

  # Node.js 25+/26+ (e.g. CachyOS/Arch) no longer bundles Corepack.
  # Download Yarn 4's official single-file release locally inside .cache/kde-tools.
  local yarn_cjs="$tools_dir/yarn-${YARN_VERSION}.cjs"
  if [ ! -s "$yarn_cjs" ]; then
    echo "==> Downloading Yarn ${YARN_VERSION} into $tools_dir (Corepack not bundled in Node $(node -v))..."
    curl -fsSL "$YARN_RELEASE_URL" -o "${yarn_cjs}.tmp"
    mv "${yarn_cjs}.tmp" "$yarn_cjs"
  fi

  cat > "$bin_dir/yarn" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
exec node "$SCRIPT_DIR/../yarn-4.5.3.cjs" "$@"
EOF
  chmod 0755 "$bin_dir/yarn"
  export PATH="$bin_dir:$PATH"
  echo "==> Using local Yarn $(yarn --version)"
}

compute_tree_hash() {
  python3 - "$@" <<'PY'
import hashlib, os, sys

h = hashlib.sha256()
skip_dirs = {'node_modules', 'dist', 'target', '.git', '.cache'}
files = []

for root_arg in sys.argv[1:]:
    if os.path.isfile(root_arg):
        files.append(root_arg)
    elif os.path.isdir(root_arg):
        for dirpath, dirnames, filenames in os.walk(root_arg):
            dirnames[:] = sorted(d for d in dirnames if d not in skip_dirs)
            for fn in sorted(filenames):
                if fn.endswith('.tgz'):
                    continue
                files.append(os.path.join(dirpath, fn))

for path in sorted(set(files)):
    h.update(path.encode('utf-8', 'surrogateescape'))
    h.update(b'\0')
    try:
        with open(path, 'rb') as f:
            while True:
                chunk = f.read(65536)
                if not chunk:
                    break
                h.update(chunk)
    except OSError:
        h.update(b'<missing>')
    h.update(b'\0')

print(h.hexdigest())
PY
}

stamp_matches() {
  local name="$1" expected="$2"
  local file="$STAMP_DIR/${name}.sha256"
  [ "$FULL_REBUILD" -eq 0 ] && [ -f "$file" ] && [ "$(cat "$file")" = "$expected" ]
}

write_stamp() {
  local name="$1" value="$2"
  mkdir -p "$STAMP_DIR"
  printf '%s\n' "$value" > "$STAMP_DIR/${name}.sha256"
}

if [ "$SKIP_BUILD" -eq 0 ]; then
  echo "==> Build profile: march=${ATOMIC_KDE_RESOLVED_MARCH}, ram=${ATOMIC_KDE_TOTAL_RAM_GIB}GiB (${ATOMIC_KDE_EFFECTIVE_RAM_PROFILE}), lto=${CARGO_PROFILE_RELEASE_LTO}, incremental=${CARGO_PROFILE_RELEASE_INCREMENTAL}, cgu=${CARGO_PROFILE_RELEASE_CODEGEN_UNITS}, jobs=${CARGO_BUILD_JOBS}"

  bootstrap_yarn
  yarn config set -H enableImmutableInstalls false

  yarn_hash="$(compute_tree_hash yarn.lock package.json web-app/package.json core/package.json)"
  if stamp_matches "yarn-install" "$yarn_hash" && [ -d "$REPO_ROOT/node_modules" ]; then
    echo "==> Skipping yarn install (unchanged; pass --full to force)"
  else
    echo "==> Installing JS dependencies..."
    yarn install
    write_stamp "yarn-install" "$yarn_hash"
  fi

  core_ext_hash="$(compute_tree_hash core extensions src-tauri/plugins package.json)"
  if stamp_matches "core-ext" "$core_ext_hash" \
    && [ -d "$REPO_ROOT/core/dist" ] \
    && compgen -G "$REPO_ROOT/src-tauri/resources/pre-install/*.tgz" >/dev/null \
    && [ -f "$REPO_ROOT/src-tauri/resources/LICENSE" ]; then
    echo "==> Skipping core/extensions/plugins rebuild (unchanged; pass --full to force)"
  else
    echo "==> Building Tauri plugin APIs, core, and extensions..."
    yarn build:tauri:plugin:api
    yarn build:core
    yarn build:extensions
    yarn copy:assets:tauri
    write_stamp "core-ext" "$core_ext_hash"
  fi

  sidecars_hash="$(compute_tree_hash package.json scripts/download-bin.mjs scripts/download-core.mjs scripts/download-atomic-agent.mjs)"
  if stamp_matches "sidecars" "$sidecars_hash" \
    && [ -x "$REPO_ROOT/src-tauri/resources/atomic-agent/atomic-agent" ] \
    && node scripts/download-core.mjs --verify-only >/dev/null 2>&1; then
    echo "==> Skipping sidecar/core/atomic-agent downloads (up to date; pass --full to force)"
  else
    echo "==> Downloading bundled sidecars, atomic-chat-core, and atomic-agent..."
    yarn download:bin
    yarn download:core
    node scripts/download-atomic-agent.mjs
    node scripts/download-core.mjs --verify-only
    write_stamp "sidecars" "$sidecars_hash"
  fi

  icons_hash="$(compute_tree_hash src-tauri/icons/icon.png)"
  if stamp_matches "icons" "$icons_hash" && [ -f "$REPO_ROOT/src-tauri/icons/128x128.png" ]; then
    echo "==> Skipping icon generation (unchanged; pass --full to force)"
  else
    echo "==> Generating icons..."
    yarn build:icon
    write_stamp "icons" "$icons_hash"
  fi

  echo "==> Building web app & native release binary (${ATOMIC_KDE_RESOLVED_MARCH}, lto=${CARGO_PROFILE_RELEASE_LTO})..."
  # Enable system tray support by default (also runtime-configurable via kde.env).
  ENABLE_SYSTEM_TRAY_ICON=true \
    yarn tauri build --no-bundle --config src-tauri/tauri.linux.conf.json
fi

echo "==> Assembling self-contained single-folder install at: $INSTALL_DIR"
PKG_ARGS=(scripts/package-kde-portable.mjs --out "$INSTALL_DIR")
if [ -n "$ARCHIVE_PATH" ]; then
  PKG_ARGS+=(--archive "$ARCHIVE_PATH")
fi
node "${PKG_ARGS[@]}"

if [ "$WITH_DESKTOP" -eq 1 ]; then
  echo "==> Registering KDE Application Launcher entry..."
  "$INSTALL_DIR/desktop-integration.sh" install
fi

cat <<EOF

Done! Atomic Chat KDE (${ATOMIC_KDE_RESOLVED_MARCH}) is installed cleanly inside a single folder:
  $INSTALL_DIR

Launch:
  "$INSTALL_DIR/atomic-chat-kde"

Configure Wayland/NVIDIA/tray behavior:
  "$INSTALL_DIR/kde.env"

Optional KDE Application Launcher (.desktop) integration:
  "$INSTALL_DIR/desktop-integration.sh" install
  "$INSTALL_DIR/desktop-integration.sh" uninstall

Diagnostics:
  "$INSTALL_DIR/atomic-chat-kde" --diagnose
EOF
