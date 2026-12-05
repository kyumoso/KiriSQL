#!/bin/bash
set -euo pipefail
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.cargo/bin:$PATH"
cd "$(dirname "$0")"
sh build.sh
if [ -d "/Applications/KiriSQL.app" ]; then
  open "/Applications/KiriSQL.app"
fi
