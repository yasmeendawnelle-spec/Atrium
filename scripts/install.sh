#!/usr/bin/env sh
set -eu

REPO="yasmeendawnelle-spec/Atrium"
VERSION="${ATRIUM_VERSION:-latest}"
INSTALL_DIR="${ATRIUM_INSTALL_DIR:-$HOME/.local/bin}"
LOCAL_BINARY=""
UNINSTALL=0
ROSETTA_FALLBACK=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --version)
      VERSION="${2:?--version requires a value}"
      shift 2
      ;;
    --dir)
      INSTALL_DIR="${2:?--dir requires a value}"
      shift 2
      ;;
    --local)
      LOCAL_BINARY="${2:?--local requires a path}"
      shift 2
      ;;
    --uninstall)
      UNINSTALL=1
      shift 1
      ;;
    -h|--help)
      echo "Usage: install.sh [--version <tag>] [--dir <install-dir>] [--local <binary>] [--uninstall]"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 2
      ;;
  esac
done

TARGET="$INSTALL_DIR/atrium"

if [ "$UNINSTALL" -eq 1 ]; then
  if [ -f "$TARGET" ]; then
    rm -f "$TARGET"
    echo "Removed Atrium CLI from $TARGET"
  else
    echo "Atrium CLI was not found at $TARGET"
  fi
  exit 0
fi

OS_RAW="$(uname -s)"
ARCH_RAW="$(uname -m)"

case "$OS_RAW" in
  Darwin) PLATFORM="darwin" ;;
  Linux) PLATFORM="linux" ;;
  *)
    echo "Unsupported OS: $OS_RAW (use install.ps1 on Windows)" >&2
    exit 1
    ;;
esac

case "$ARCH_RAW" in
  x86_64|amd64) ARCH="x64" ;;
  arm64|aarch64) ARCH="arm64" ;;
  *)
    if [ -z "$LOCAL_BINARY" ]; then
      echo "Unsupported architecture: $ARCH_RAW. Install via 'npm install -g @atrium-ai/cli' or 'npm run cli:install'." >&2
      exit 1
    fi
    ARCH="$ARCH_RAW"
    ;;
esac

mkdir -p "$INSTALL_DIR"
TMP_FILE="$INSTALL_DIR/.atrium.tmp.$$"
SUMS_FILE="$INSTALL_DIR/.atrium.sums.$$"
trap 'rm -f "$TMP_FILE" "$SUMS_FILE"' EXIT INT TERM

if [ -n "$LOCAL_BINARY" ]; then
  if [ ! -f "$LOCAL_BINARY" ]; then
    echo "Local binary not found: $LOCAL_BINARY" >&2
    exit 1
  fi
  cp "$LOCAL_BINARY" "$TMP_FILE"
else
  if ! command -v curl >/dev/null 2>&1 && ! command -v wget >/dev/null 2>&1; then
    echo "Neither curl nor wget was found in PATH." >&2
    exit 1
  fi

  release_url() {
    if [ "$VERSION" = "latest" ]; then
      echo "https://github.com/${REPO}/releases/latest/download/$1"
    else
      case "$VERSION" in
        v*) echo "https://github.com/${REPO}/releases/download/${VERSION}/$1" ;;
        *) echo "https://github.com/${REPO}/releases/download/v${VERSION}/$1" ;;
      esac
    fi
  }

  download() {
    if command -v curl >/dev/null 2>&1; then
      curl -fsSL "$1" -o "$2"
    else
      wget -qO "$2" "$1"
    fi
  }

  ASSET="atrium-${PLATFORM}-${ARCH}"
  echo "Downloading Atrium CLI (${ASSET})..."
  if ! download "$(release_url "$ASSET")" "$TMP_FILE"; then
    if [ "$PLATFORM" = "darwin" ] && [ "$ARCH" = "arm64" ]; then
      # A release can miss the Apple Silicon build; the Intel build runs under Rosetta 2.
      ASSET="atrium-darwin-x64"
      ROSETTA_FALLBACK=1
      echo "No Apple Silicon build in this release; downloading ${ASSET} instead (runs under Rosetta 2)..."
      if ! download "$(release_url "$ASSET")" "$TMP_FILE"; then
        echo "Download failed: $(release_url "$ASSET")" >&2
        exit 1
      fi
    else
      echo "Download failed: $(release_url "$ASSET")" >&2
      exit 1
    fi
  fi

  SUMS_URL="$(release_url "SHA256SUMS.txt")"
  echo "Verifying SHA-256 checksum for ${ASSET}..."
  if ! download "$SUMS_URL" "$SUMS_FILE"; then
    echo "Failed to download checksum manifest: ${SUMS_URL}" >&2
    echo "Refusing to install unverified binary." >&2
    exit 1
  fi

  EXPECTED_SHA="$(tr -d '\r' < "$SUMS_FILE" | awk -v target="$ASSET" '{ name=$2; sub(/^\*/, "", name); if (name == target) { print tolower($1); exit } }')"
  if [ -z "$EXPECTED_SHA" ] || ! printf '%s\n' "$EXPECTED_SHA" | grep -Eq '^[0-9a-f]{64}$'; then
    echo "No valid SHA-256 entry for ${ASSET} in SHA256SUMS.txt. Refusing to install unverified binary." >&2
    exit 1
  fi

  if command -v sha256sum >/dev/null 2>&1; then
    ACTUAL_SHA="$(sha256sum "$TMP_FILE" | awk '{ print tolower($1) }')"
  elif command -v shasum >/dev/null 2>&1; then
    ACTUAL_SHA="$(shasum -a 256 "$TMP_FILE" | awk '{ print tolower($1) }')"
  elif command -v openssl >/dev/null 2>&1; then
    ACTUAL_SHA="$(openssl dgst -sha256 "$TMP_FILE" | awk '{ print tolower($NF) }')"
  else
    echo "No SHA-256 verification tool (sha256sum, shasum, or openssl) was found in PATH." >&2
    exit 1
  fi

  if [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then
    echo "SHA-256 checksum mismatch for ${ASSET}!" >&2
    echo "  expected: ${EXPECTED_SHA}" >&2
    echo "  actual:   ${ACTUAL_SHA}" >&2
    echo "Refusing to install unverified binary." >&2
    exit 1
  fi
  echo "Verified SHA-256 checksum for ${ASSET}."
fi

chmod 0755 "$TMP_FILE"
mv -f "$TMP_FILE" "$TARGET"

if ! VER_OUT="$("$TARGET" --version 2>&1)"; then
  if [ "$ROSETTA_FALLBACK" -eq 1 ]; then
    echo "The Intel build needs Rosetta 2. Install it with: softwareupdate --install-rosetta --agree-to-license" >&2
  else
    echo "The installed binary did not start: ${VER_OUT}" >&2
  fi
  exit 1
fi
echo ""
echo "Installed Atrium CLI (${VER_OUT}) -> ${TARGET}"

case ":$PATH:" in
  *":$INSTALL_DIR:"*)
    echo 'Type "atrium" in any terminal to launch!'
    ;;
  *)
    SHELL_NAME="$(basename "${SHELL:-sh}")"
    RC_FILE=""
    EXPORT_LINE="export PATH=\"$INSTALL_DIR:\$PATH\""
    case "$SHELL_NAME" in
      zsh) RC_FILE="$HOME/.zshrc" ;;
      bash)
        if [ -f "$HOME/.bashrc" ] || [ "$PLATFORM" = "linux" ]; then
          RC_FILE="$HOME/.bashrc"
        else
          RC_FILE="$HOME/.bash_profile"
        fi
        ;;
      fish)
        RC_FILE="$HOME/.config/fish/config.fish"
        EXPORT_LINE="fish_add_path \"$INSTALL_DIR\""
        mkdir -p "$(dirname "$RC_FILE")"
        ;;
      *) RC_FILE="$HOME/.profile" ;;
    esac

    if [ -n "$RC_FILE" ]; then
      if [ ! -f "$RC_FILE" ] || ! grep -Fqs "$INSTALL_DIR" "$RC_FILE"; then
        printf '\n# Added by Atrium CLI installer\n%s\n' "$EXPORT_LINE" >> "$RC_FILE"
        echo "Added $INSTALL_DIR to $RC_FILE."
      fi
      echo "Run: source \"$RC_FILE\"  (or open a new terminal), then type \"atrium\" to launch!"
    fi
    ;;
esac
