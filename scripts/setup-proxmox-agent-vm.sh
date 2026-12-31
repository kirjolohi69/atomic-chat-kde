#!/usr/bin/env bash
# Turnkey provisioning script for an isolated Proxmox VM running Atomic Agent.
#
# Run inside a fresh Debian, Ubuntu, or Arch/CachyOS VM on Proxmox:
#   sudo bash scripts/setup-proxmox-agent-vm.sh
#
# Then in Atomic Chat (KDE) -> Agent Mode -> Environment badge -> Remote Proxmox VM:
#   Paste the printed Agent Server URL and API Key.
set -euo pipefail

REPO="AtomicBot-ai/atomic-agent"
FALLBACK_TAG="v0.12.0"

BIND_HOST="0.0.0.0"
PORT="8787"
TAG=""
SERVICE_USER="atomic-agent"
INSTALL_DIR="/opt/atomic-agent"
STATE_ROOT="/var/lib/atomic-agent"
ENV_FILE="/etc/atomic-agent/env"
SKIP_BROWSER=0
ROTATE_KEY=0

usage() {
  cat <<EOF
Usage: sudo $0 [options]

Provision an isolated Proxmox VM as a remote Atomic Agent execution environment
(compatible with Atomic Chat KDE's Remote Proxmox VM target and Turbo mode).

Options:
  --port <port>          HTTP listen port (default: ${PORT})
  --host <addr>          HTTP bind address (default: ${BIND_HOST})
  --tag <vX.Y.Z>         Pin a specific AtomicBot-ai/atomic-agent release tag
  --user <name>          Dedicated non-root service user (default: ${SERVICE_USER})
  --install-dir <path>   Binary install directory (default: ${INSTALL_DIR})
  --state-dir <path>     State & workspace root (default: ${STATE_ROOT})
  --skip-browser         Skip Chromium/Playwright browser dependencies
  --rotate-key           Regenerate ATOMIC_AGENT_API_KEY even if one exists
  -h, --help             Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --port)
      PORT="${2:?--port requires a value}"
      shift 2
      ;;
    --host)
      BIND_HOST="${2:?--host requires a value}"
      shift 2
      ;;
    --tag)
      TAG="${2:?--tag requires a value}"
      shift 2
      ;;
    --user)
      SERVICE_USER="${2:?--user requires a value}"
      shift 2
      ;;
    --install-dir)
      INSTALL_DIR="${2:?--install-dir requires a value}"
      shift 2
      ;;
    --state-dir)
      STATE_ROOT="${2:?--state-dir requires a value}"
      shift 2
      ;;
    --skip-browser)
      SKIP_BROWSER=1
      shift
      ;;
    --rotate-key)
      ROTATE_KEY=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [[ "${EUID}" -ne 0 ]]; then
  echo "Please run this script as root (e.g. sudo bash $0)." >&2
  exit 1
fi

ARCH_RAW="$(uname -m)"
case "$ARCH_RAW" in
  x86_64|amd64) ARCH="x64" ;;
  aarch64|arm64) ARCH="arm64" ;;
  *)
    echo "Unsupported CPU architecture: ${ARCH_RAW}" >&2
    exit 1
    ;;
esac

install_packages() {
  if command -v apt-get >/dev/null 2>&1; then
    echo "==> Installing base tools via apt-get..."
    export DEBIAN_FRONTEND=noninteractive
    apt-get update -qq
    apt-get install -y -qq \
      ca-certificates \
      curl \
      git \
      jq \
      openssl \
      python3 \
      python3-venv \
      ripgrep \
      tar \
      unzip \
      xz-utils

    # Install GitHub CLI (gh) if available in distro repos
    if apt-cache show gh >/dev/null 2>&1; then
      apt-get install -y -qq gh || true
    fi

    # Install Node.js if missing (useful for Playwright & project tooling)
    if ! command -v node >/dev/null 2>&1; then
      apt-get install -y -qq nodejs npm || true
    fi

    if [[ "$SKIP_BROWSER" -eq 0 ]]; then
      echo "==> Installing headless Chromium / Playwright dependencies..."
      if apt-cache show chromium >/dev/null 2>&1; then
        apt-get install -y -qq chromium || true
      elif apt-cache show chromium-browser >/dev/null 2>&1; then
        apt-get install -y -qq chromium-browser || true
      fi
      apt-get install -y -qq \
        fonts-liberation \
        libasound2t64 \
        libatk-bridge2.0-0 \
        libatk1.0-0 \
        libcups2 \
        libdbus-1-3 \
        libdrm2 \
        libgbm1 \
        libgtk-3-0 \
        libnspr4 \
        libnss3 \
        libxcomposite1 \
        libxdamage1 \
        libxfixes3 \
        libxkbcommon0 \
        libxrandr2 2>/dev/null || \
      apt-get install -y -qq \
        fonts-liberation \
        libasound2 \
        libatk-bridge2.0-0 \
        libatk1.0-0 \
        libcups2 \
        libdbus-1-3 \
        libdrm2 \
        libgbm1 \
        libgtk-3-0 \
        libnspr4 \
        libnss3 \
        libxcomposite1 \
        libxdamage1 \
        libxfixes3 \
        libxkbcommon0 \
        libxrandr2 || true
    fi
  elif command -v pacman >/dev/null 2>&1; then
    echo "==> Installing base tools via pacman..."
    local pkgs=(
      ca-certificates
      curl
      git
      github-cli
      jq
      nodejs
      npm
      openssl
      python
      ripgrep
      tar
      unzip
    )
    if [[ "$SKIP_BROWSER" -eq 0 ]]; then
      pkgs+=(chromium)
    fi
    pacman -Sy --needed --noconfirm "${pkgs[@]}"
  else
    echo "Warning: Neither apt-get nor pacman found; assuming curl, tar, git, and openssl are installed." >&2
  fi
}

resolve_release_tag() {
  if [[ -n "$TAG" ]]; then
    if [[ "$TAG" != v* ]]; then
      TAG="v${TAG}"
    fi
    echo "$TAG"
    return
  fi

  local resolved=""
  resolved="$(
    curl -fsSL -H 'User-Agent: atomic-chat-kde-proxmox-setup' \
      -H 'Accept: application/vnd.github+json' \
      "https://api.github.com/repos/${REPO}/releases?per_page=20" 2>/dev/null \
    | jq -r '[.[] | select(.draft == false and .prerelease == false) | .tag_name | select(test("^v[0-9]+\\.[0-9]+\\.[0-9]+"))][0] // empty' \
    || true
  )"
  if [[ -n "$resolved" ]]; then
    echo "$resolved"
  else
    echo "$FALLBACK_TAG"
  fi
}

install_atomic_agent() {
  local resolved_tag="$1"
  local archive_name="atomic-agent-linux-${ARCH}.tar.gz"
  local base_url="https://github.com/${REPO}/releases/download/${resolved_tag}"
  local work_dir
  work_dir="$(mktemp -d)"
  # Clean up temp files when this function returns
  trap 'rm -rf -- "${work_dir:-}"' RETURN

  echo "==> Downloading Atomic Agent ${resolved_tag} (${archive_name})..."
  curl -fsSL -H 'User-Agent: atomic-chat-kde-proxmox-setup' \
    "${base_url}/${archive_name}" -o "${work_dir}/${archive_name}"
  curl -fsSL -H 'User-Agent: atomic-chat-kde-proxmox-setup' \
    "${base_url}/${archive_name}.sha256" -o "${work_dir}/${archive_name}.sha256"

  local expected_sha actual_sha
  expected_sha="$(grep -Eo '[a-fA-F0-9]{64}' "${work_dir}/${archive_name}.sha256" | head -n 1 | tr '[:upper:]' '[:lower:]')"
  if [[ -z "$expected_sha" ]]; then
    echo "Failed to parse SHA-256 checksum from ${base_url}/${archive_name}.sha256" >&2
    exit 1
  fi
  actual_sha="$(sha256sum "${work_dir}/${archive_name}" | awk '{print tolower($1)}')"
  if [[ "$actual_sha" != "$expected_sha" ]]; then
    echo "SHA-256 mismatch for ${archive_name}: expected ${expected_sha}, got ${actual_sha}" >&2
    exit 1
  fi
  echo "==> Verified SHA-256 (${actual_sha:0:16}...)"

  mkdir -p "${work_dir}/extracted"
  tar -xzf "${work_dir}/${archive_name}" -C "${work_dir}/extracted"

  local payload_dir="${work_dir}/extracted"
  if [[ ! -f "${payload_dir}/atomic-agent" ]]; then
    local nested
    nested="$(find "${work_dir}/extracted" -mindepth 1 -maxdepth 2 -type f -name 'atomic-agent' -print -quit || true)"
    if [[ -n "$nested" ]]; then
      payload_dir="$(dirname "$nested")"
    fi
  fi

  if [[ ! -f "${payload_dir}/atomic-agent" ]]; then
    echo "Error: extracted archive did not contain 'atomic-agent' binary." >&2
    exit 1
  fi

  chmod 0755 "${payload_dir}/atomic-agent"
  if [[ -f "${payload_dir}/vendor/rg" ]]; then
    chmod 0755 "${payload_dir}/vendor/rg"
  fi
  printf '%s-linux-%s\n' "${resolved_tag}" "${ARCH}" > "${payload_dir}/.version"

  local staging="${INSTALL_DIR}.staging.$$"
  rm -rf -- "$staging"
  mkdir -p "$(dirname "$INSTALL_DIR")"
  cp -a "$payload_dir" "$staging"
  rm -rf -- "$INSTALL_DIR"
  mv "$staging" "$INSTALL_DIR"
  ln -sf "${INSTALL_DIR}/atomic-agent" /usr/local/bin/atomic-agent
  echo "==> Installed Atomic Agent ${resolved_tag} to ${INSTALL_DIR}"
}

setup_user_and_env() {
  if ! id -u "$SERVICE_USER" >/dev/null 2>&1; then
    echo "==> Creating dedicated non-root user '${SERVICE_USER}'..."
    useradd --system --create-home --home-dir "${STATE_ROOT}" --shell /bin/bash "$SERVICE_USER"
  fi

  mkdir -p "${STATE_ROOT}/state" "${STATE_ROOT}/workspace" "$(dirname "$ENV_FILE")"
  chown -R "${SERVICE_USER}:${SERVICE_USER}" "${STATE_ROOT}"

  local api_key=""
  if [[ "$ROTATE_KEY" -eq 0 && -f "$ENV_FILE" ]]; then
    api_key="$(grep -E '^ATOMIC_AGENT_API_KEY=' "$ENV_FILE" | head -n 1 | cut -d= -f2- || true)"
  fi
  if [[ -z "$api_key" ]]; then
    api_key="$(openssl rand -hex 24)"
  fi

  cat > "$ENV_FILE" <<EOF
ATOMIC_AGENT_API_KEY=${api_key}
ATOMIC_AGENT_DATA_DIR=${STATE_ROOT}/state
EOF
  chown "${SERVICE_USER}:${SERVICE_USER}" "$ENV_FILE"
  chmod 0600 "$ENV_FILE"
  GENERATED_API_KEY="$api_key"
}

install_systemd_service() {
  local unit_path="/etc/systemd/system/atomic-agent.service"
  echo "==> Installing systemd service ${unit_path}..."
  cat > "$unit_path" <<EOF
[Unit]
Description=Atomic Agent Remote Execution Daemon (Proxmox VM)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${SERVICE_USER}
Group=${SERVICE_USER}
WorkingDirectory=${STATE_ROOT}/workspace
EnvironmentFile=${ENV_FILE}
ExecStart=${INSTALL_DIR}/atomic-agent serve --host ${BIND_HOST} --port ${PORT} --no-parent-exit
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
EOF

  systemctl daemon-reload
  systemctl enable --now atomic-agent.service

  echo "==> Waiting for Atomic Agent HTTP server on port ${PORT}..."
  local ready=0
  for _ in $(seq 1 30); do
    if curl -fsS "http://127.0.0.1:${PORT}/health" >/dev/null 2>&1; then
      ready=1
      break
    fi
    sleep 0.5
  done

  if [[ "$ready" -ne 1 ]]; then
    echo "Warning: atomic-agent.service did not respond to /health within 15s." >&2
    echo "Check logs with: journalctl -u atomic-agent.service -n 50 --no-pager" >&2
  fi
}

main() {
  install_packages
  local resolved_tag
  resolved_tag="$(resolve_release_tag)"
  install_atomic_agent "$resolved_tag"
  setup_user_and_env
  install_systemd_service

  local primary_ip
  primary_ip="$(hostname -I 2>/dev/null | awk '{print $1}')"
  if [[ -z "$primary_ip" ]]; then
    primary_ip="<VM-LAN-IP>"
  fi

  cat <<EOF

========================================================================
Atomic Agent Proxmox VM is ready!
========================================================================
  Version          : ${resolved_tag} (linux-${ARCH})
  Service status   : systemctl status atomic-agent.service
  Agent Workspace  : ${STATE_ROOT}/workspace
  Agent State Dir  : ${STATE_ROOT}/state

Paste these into Atomic Chat KDE:
  (Agent Mode -> top-right Environment badge -> Remote Proxmox VM)

  Agent Server URL : http://${primary_ip}:${PORT}
  VM API Key       : ${GENERATED_API_KEY}

Optional: Using your desktop RTX 3090 Ollama from this VM
  1. On CachyOS, start Ollama with OLLAMA_HOST=0.0.0.0:11434 (allow only
     this VM's IP in your firewall, e.g. ufw/nftables).
  2. In Atomic Chat's Remote Proxmox VM settings, set:
       Desktop Ollama URL from VM = http://<your-cachyos-lan-ip>:11434
========================================================================
EOF
}

main
