#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DRIVE="${BACKUP_DRIVE:-/mnt/Drive}"
SRC="${WORKSPACE_DIR:-$REPO_ROOT/workspace}"
DEST="$DRIVE/whatsapp-docs/$(date +%F)"

DRY=0
[[ "${1:-}" == "--dry-run" ]] && DRY=1

if [[ ! -d "$DRIVE" ]]; then
  echo "[backup-docs] drive not mounted at $DRIVE" >&2
  exit 1
fi

shopt -s nullglob
files=("$SRC"/*)
if [[ ${#files[@]} -eq 0 ]]; then
  echo "[backup-docs] nothing to copy"
  exit 0
fi

if [[ $DRY -eq 1 ]]; then
  for f in "${files[@]}"; do
    echo "[dry-run] would copy $f -> $DEST/$(basename "$f")"
  done
  exit 0
fi

mkdir -p "$DEST"
copied=0
for f in "${files[@]}"; do
  name=$(basename "$f")
  if [[ -e "$DEST/$name" ]]; then
    echo "[backup-docs] skip (already there): $name"
    continue
  fi
  cp -a "$f" "$DEST/$name"
  echo "[backup-docs] copied $name"
  copied=$((copied + 1))
done
echo "[backup-docs] done: $copied file(s) -> $DEST"
