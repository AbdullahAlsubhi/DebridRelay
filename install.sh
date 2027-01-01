#!/usr/bin/env sh
# DebridRelay Installer for macOS (Apple Silicon & Intel) & Linux (x86_64)
# Usage: curl -fsSL https://raw.githubusercontent.com/AbdullahAlsubhi/DebridRelay/main/install.sh | sh
set -eu

REPO="AbdullahAlsubhi/DebridRelay"
API_URL="https://api.github.com/repos/${REPO}/releases/latest"
OS="$(uname -s)"
ARCH="$(uname -m)"

if ! command -v curl >/dev/null 2>&1; then
  printf '  [!] Required command not found: curl\n' >&2
  exit 1
fi

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    return 1
  fi
}

verify_checksum() {
  FILE_PATH="$1"
  FILE_NAME="$2"
  SUMS_URL="$3"
  if [ -z "$SUMS_URL" ]; then
    return 0
  fi
  printf '  --> Verifying SHA-256 checksum...\n'
  curl -fsSL "$SUMS_URL" -o "${TMP_DIR}/SHA256SUMS.txt"
  EXPECTED="$(grep -F " ${FILE_NAME}" "${TMP_DIR}/SHA256SUMS.txt" | awk '{print $1}' | head -n 1 || true)"
  if [ -n "$EXPECTED" ]; then
    ACTUAL="$(sha256_file "$FILE_PATH" || true)"
    if [ -n "$ACTUAL" ] && [ "$ACTUAL" != "$EXPECTED" ]; then
      printf '  [!] SHA-256 checksum mismatch! Aborting.\n' >&2
      exit 1
    fi
    printf '  [OK] SHA-256 verified\n'
  fi
}

printf '\n  DebridRelay Installer (%s %s)\n  https://github.com/%s\n\n' "$OS" "$ARCH" "$REPO"
printf '  --> Checking latest release...\n'
RELEASE_JSON="$(curl -fsSL -H 'Accept: application/vnd.github+json' -H 'User-Agent: DebridRelay-Installer' "$API_URL")"
TAG="$(printf '%s' "$RELEASE_JSON" | grep -oE '"tag_name"[[:space:]]*:[[:space:]]*"[^"]+"' | head -n 1 | cut -d'"' -f4)"
SUMS_URL="$(printf '%s' "$RELEASE_JSON" | grep -oE '"browser_download_url"[[:space:]]*:[[:space:]]*"[^"]+SHA256SUMS\.txt"' | head -n 1 | cut -d'"' -f4 || true)"

TMP_DIR="$(mktemp -d)"
MOUNT_DIR=""
cleanup() {
  if [ -n "$MOUNT_DIR" ] && [ -d "$MOUNT_DIR" ]; then
    hdiutil detach "$MOUNT_DIR" -quiet 2>/dev/null || true
  fi
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

if [ "$OS" = "Darwin" ]; then
  DMG_URL="$(printf '%s' "$RELEASE_JSON" | grep -oE '"browser_download_url"[[:space:]]*:[[:space:]]*"[^"]+universal\.dmg"' | head -n 1 | cut -d'"' -f4 || true)"
  if [ -z "$DMG_URL" ]; then
    if [ "$ARCH" = "arm64" ]; then
      DMG_URL="$(printf '%s' "$RELEASE_JSON" | grep -oE '"browser_download_url"[[:space:]]*:[[:space:]]*"[^"]+(aarch64|arm64)\.dmg"' | head -n 1 | cut -d'"' -f4 || true)"
    else
      DMG_URL="$(printf '%s' "$RELEASE_JSON" | grep -oE '"browser_download_url"[[:space:]]*:[[:space:]]*"[^"]+(x64|x86_64)\.dmg"' | head -n 1 | cut -d'"' -f4 || true)"
    fi
  fi
  if [ -z "$DMG_URL" ]; then
    DMG_URL="$(printf '%s' "$RELEASE_JSON" | grep -oE '"browser_download_url"[[:space:]]*:[[:space:]]*"[^"]+\.dmg"' | head -n 1 | cut -d'"' -f4 || true)"
  fi
  if [ -z "$DMG_URL" ]; then
    printf '  [!] Could not find macOS .dmg in release %s.\n' "${TAG:-latest}" >&2
    exit 1
  fi

  DMG_NAME="$(basename "$DMG_URL")"
  printf '  --> Downloading %s (%s)...\n' "$DMG_NAME" "$TAG"
  curl -fL --progress-bar "$DMG_URL" -o "${TMP_DIR}/${DMG_NAME}"
  verify_checksum "${TMP_DIR}/${DMG_NAME}" "$DMG_NAME" "$SUMS_URL"

  MOUNT_DIR="${TMP_DIR}/mnt"
  mkdir -p "$MOUNT_DIR"
  printf '  --> Mounting disk image...\n'
  hdiutil attach "${TMP_DIR}/${DMG_NAME}" -mountpoint "$MOUNT_DIR" -nobrowse -quiet

  APP_SRC="$(find "$MOUNT_DIR" -maxdepth 2 -name '*.app' | head -n 1 || true)"
  if [ -z "$APP_SRC" ]; then
    printf '  [!] No .app bundle found inside %s.\n' "$DMG_NAME" >&2
    exit 1
  fi

  TARGET_APPS="/Applications"
  if [ ! -w "$TARGET_APPS" ]; then
    TARGET_APPS="${HOME}/Applications"
    mkdir -p "$TARGET_APPS"
  fi
  APP_DST="${TARGET_APPS}/DebridRelay.app"
  printf '  --> Installing to %s...\n' "$APP_DST"
  rm -rf "$APP_DST"
  cp -R "$APP_SRC" "$APP_DST"
  xattr -cr "$APP_DST" 2>/dev/null || true

  hdiutil detach "$MOUNT_DIR" -quiet 2>/dev/null || true
  MOUNT_DIR=""

  printf '\n  [OK] DebridRelay %s installed to %s\n' "$TAG" "$APP_DST"
  printf '       Open DebridRelay from Spotlight or Applications.\n\n'
  exit 0
fi

# ---- Linux (x86_64 AppImage) ----
if [ "$ARCH" != "x86_64" ] && [ "$ARCH" != "amd64" ]; then
  printf '  [!] Prebuilt Linux AppImage currently targets x86_64 (detected: %s).\n' "$ARCH" >&2
  exit 1
fi

INSTALL_DIR="${HOME}/.local/bin"
APP_DIR="${HOME}/.local/share/applications"
ICON_DIR="${HOME}/.local/share/icons/hicolor/256x256/apps"
BIN_PATH="${INSTALL_DIR}/debridrelay"

APPIMAGE_URL="$(printf '%s' "$RELEASE_JSON" | grep -oE '"browser_download_url"[[:space:]]*:[[:space:]]*"[^"]+\.AppImage"' | head -n 1 | cut -d'"' -f4 || true)"
if [ -z "$APPIMAGE_URL" ]; then
  printf '  [!] Could not find Linux AppImage in release %s.\n' "${TAG:-latest}" >&2
  exit 1
fi

APPIMAGE_NAME="$(basename "$APPIMAGE_URL")"
printf '  --> Downloading %s (%s)...\n' "$APPIMAGE_NAME" "$TAG"
curl -fL --progress-bar "$APPIMAGE_URL" -o "${TMP_DIR}/${APPIMAGE_NAME}"
verify_checksum "${TMP_DIR}/${APPIMAGE_NAME}" "$APPIMAGE_NAME" "$SUMS_URL"

mkdir -p "$INSTALL_DIR" "$APP_DIR" "$ICON_DIR"
mv "${TMP_DIR}/${APPIMAGE_NAME}" "$BIN_PATH"
chmod +x "$BIN_PATH"

curl -fsSL "https://raw.githubusercontent.com/${REPO}/main/docs/images/logo.png" -o "${ICON_DIR}/debridrelay.png" 2>/dev/null || true

cat > "${APP_DIR}/debridrelay.desktop" <<EOF
[Desktop Entry]
Name=DebridRelay
Comment=Debrid search, cloud manager & multi-connection download manager
Exec=${BIN_PATH} %U
Icon=debridrelay
Terminal=false
Type=Application
Categories=Network;Utility;
MimeType=x-scheme-handler/magnet;application/x-bittorrent;
EOF

printf '\n  [OK] DebridRelay %s installed to %s\n' "$TAG" "$BIN_PATH"
printf '       Run "debridrelay" (ensure ~/.local/bin is in your PATH) or launch from your app menu.\n\n'
