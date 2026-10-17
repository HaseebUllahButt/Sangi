#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

echo "== Sangi setup =="

if [[ ! -f .env ]]; then
  cp .env.example .env
  echo "+ created .env from .env.example"
fi

if ! command -v node >/dev/null; then
  echo "node not found. Install Node.js 22.21+ or 24.5+ and run setup again."
  exit 1
fi
node -e 'const [major, minor] = process.versions.node.split(".").map(Number); if (!((major === 22 && minor >= 21) || (major === 24 && minor >= 5) || major > 24)) { console.error("Node.js 22.21+ or 24.5+ is required"); process.exit(1) }'
if [[ "$(uname -s)" != Linux ]] || ! command -v bwrap >/dev/null; then
  echo "Private user engines require Linux and bubblewrap. Install bubblewrap with your machine administrator, then run setup again."
  exit 1
fi
bwrap --unshare-all --die-with-parent --ro-bind /usr /usr --symlink usr/lib /lib --symlink usr/lib64 /lib64 -- /usr/bin/true

echo "+ installing npm dependencies..."
npm ci --no-fund --no-audit

echo "+ checking brain server (opencode)..."
if ! command -v opencode >/dev/null; then
  echo "! opencode CLI not found."
  if command -v npm >/dev/null; then
    echo "  installing via npm:"
    npm install -g opencode-ai
  else
    echo "  install it from https://opencode.ai/install and re-run"
    exit 1
  fi
fi

echo "+ checking the native isolated engine..."
node --env-file-if-exists=.env --input-type=module -e 'import {engineBinary} from "./src/isolation/tenants.js"; await engineBinary()'
echo "+ installing private Chromium..."
npx playwright install chromium

echo
echo "== Done. Next: =="
echo "1. Edit .env — set GROQ_API_KEY and ALLOWED_NUMBERS"
echo "2. Run: npm start   (bot prints a QR or 8-digit pairing code on first run)"
