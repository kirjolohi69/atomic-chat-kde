#!/usr/bin/env bash
# Optional KDE Plasma Application Launcher (.desktop) integration for a
# single-folder Atomic Chat KDE install.
#
# Creates or removes ONLY ~/.local/share/applications/chat.atomic.app.desktop
# (pointing directly at the launcher and icon inside this folder).
# All application files, models, config, and caches remain inside this folder.
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
LAUNCHER="$SCRIPT_DIR/atomic-chat-kde"
APPS_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
DESKTOP_FILE="$APPS_DIR/chat.atomic.app.desktop"

pick_icon() {
  for candidate in \
    "$SCRIPT_DIR/share/icons/hicolor/256x256/apps/chat.atomic.app.png" \
    "$SCRIPT_DIR/share/icons/hicolor/128x128/apps/chat.atomic.app.png" \
    "$SCRIPT_DIR/share/icons/hicolor/512x512/apps/chat.atomic.app.png" \
    "$SCRIPT_DIR/share/icons/hicolor/32x32/apps/chat.atomic.app.png"
  do
    if [ -f "$candidate" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  printf '%s\n' "chat.atomic.app"
}

# Quote an executable path according to the Desktop Entry Spec (Exec key).
desktop_quote() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//\$/\\\$}"
  s="${s//\`/\\\`}"
  printf '"%s"' "$s"
}

refresh_kde_caches() {
  if command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database "$APPS_DIR" >/dev/null 2>&1 || true
  fi
  if command -v kbuildsycoca6 >/dev/null 2>&1; then
    kbuildsycoca6 --noincremental >/dev/null 2>&1 || true
  elif command -v kbuildsycoca5 >/dev/null 2>&1; then
    kbuildsycoca5 --noincremental >/dev/null 2>&1 || true
  fi
}

cmd_install() {
  if [ ! -x "$LAUNCHER" ]; then
    echo "desktop-integration: launcher not found: $LAUNCHER" >&2
    exit 1
  fi
  local icon_path quoted_launcher quoted_root
  icon_path="$(pick_icon)"
  quoted_launcher="$(desktop_quote "$LAUNCHER")"
  quoted_root="$(desktop_quote "$SCRIPT_DIR")"

  mkdir -p "$APPS_DIR"
  cat > "$DESKTOP_FILE" <<EOF
[Desktop Entry]
Type=Application
Version=1.5
Name=Atomic Chat
GenericName=Local AI Chat
Comment=Run open-weight LLMs locally (KDE Plasma portable install)
Exec=${quoted_launcher} %u
Icon=${icon_path}
Terminal=false
Categories=Utility;Development;
Keywords=AI;LLM;chat;local;model;atomic;
MimeType=x-scheme-handler/atomic-chat;
StartupNotify=true
StartupWMClass=chat.atomic.app
Actions=SafeGraphics;SoftwareGraphics;OpenFolder;

[Desktop Action SafeGraphics]
Name=Launch with Safe Graphics (No DMA-BUF)
Exec=${quoted_launcher} --graphics=safe %u

[Desktop Action SoftwareGraphics]
Name=Launch with Software Rendering
Exec=${quoted_launcher} --graphics=software %u

[Desktop Action OpenFolder]
Name=Open Install Folder
Exec=xdg-open ${quoted_root}
EOF
  chmod 0644 "$DESKTOP_FILE"

  if command -v xdg-mime >/dev/null 2>&1; then
    xdg-mime default chat.atomic.app.desktop x-scheme-handler/atomic-chat >/dev/null 2>&1 || true
  fi
  refresh_kde_caches

  echo "Installed KDE launcher entry: $DESKTOP_FILE"
  echo "Points to single-folder install: $SCRIPT_DIR"
}

cmd_uninstall() {
  if [ -f "$DESKTOP_FILE" ]; then
    rm -f "$DESKTOP_FILE"
    refresh_kde_caches
    echo "Removed KDE launcher entry: $DESKTOP_FILE"
    echo "Your single-folder install ($SCRIPT_DIR) and profile data were not touched."
  else
    echo "No KDE launcher entry found at: $DESKTOP_FILE"
  fi
}

cmd_status() {
  if [ -f "$DESKTOP_FILE" ]; then
    echo "Status : installed ($DESKTOP_FILE)"
    grep -E '^(Exec|Icon|StartupWMClass)=' "$DESKTOP_FILE" || true
  else
    echo "Status : not installed (single-folder only)"
  fi
}

case "${1:-}" in
  install)   cmd_install ;;
  uninstall) cmd_uninstall ;;
  status)    cmd_status ;;
  *)
    echo "Usage: $(basename "$0") {install|uninstall|status}" >&2
    exit 2
    ;;
esac
