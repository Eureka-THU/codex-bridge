#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

if [[ ! -d node_modules ]]; then
  npm install --no-audit --no-fund
fi

if [[ "${1:-}" == "--skip-build" ]]; then
  node scripts/deploy.mjs
else
  npm run deploy
fi

echo "Make sure @agentclientprotocol/codex-acp is installed globally (npm install -g @agentclientprotocol/codex-acp) and Codex is authenticated."
