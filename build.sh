#!/bin/bash
set -euo pipefail
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.cargo/bin:$PATH"
cd "$(dirname "$0")"

if ! command -v cargo >/dev/null 2>&1; then
  echo "Rust / Cargo が見つからないため rustup を自動インストールします..."
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y
  export PATH="$HOME/.cargo/bin:$PATH"
fi

echo "Using $(rustc --version) / $(cargo --version)"

if [ ! -d node_modules ]; then
  echo "Installing npm packages..."
  npm install
fi

echo "Building KiriSQL (Rust + TypeScript / Tauri v2)..."
npm run tauri build

APP_BUNDLE="src-tauri/target/release/bundle/macos/KiriSQL.app"
DEST_APP="/Applications/KiriSQL.app"

if [ -d "$APP_BUNDLE" ]; then
  pkill -x KiriSQL 2>/dev/null || true
  sleep 0.3
  rm -rf "$DEST_APP"
  cp -R "$APP_BUNDLE" "$DEST_APP"
  echo "Installed: $DEST_APP"
fi
