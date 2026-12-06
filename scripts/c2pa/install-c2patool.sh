#!/usr/bin/env bash
# Installs the pinned c2patool (x86_64 linux) into $1/c2patool.
set -euo pipefail
C2PATOOL_VERSION="${C2PATOOL_VERSION:-0.27.23}"
DEST="${1:?usage: install-c2patool.sh DEST_DIR}"
mkdir -p "$DEST"
curl -fsSL "https://github.com/contentauth/c2pa-rs/releases/download/c2patool-v${C2PATOOL_VERSION}/c2patool-v${C2PATOOL_VERSION}-x86_64-unknown-linux-gnu.tar.gz" | tar xz -C "$DEST" --strip-components=1
test -x "$DEST/c2patool"
