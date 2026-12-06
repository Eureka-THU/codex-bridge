param(
  [switch]$SkipBuild
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot

Push-Location $RepoRoot
try {
  if (-not (Test-Path (Join-Path $RepoRoot "node_modules"))) {
    npm install --no-audit --no-fund
  }
  if ($SkipBuild) {
    node scripts/deploy.mjs
  } else {
    npm run deploy
  }
} finally {
  Pop-Location
}

Write-Host "Make sure @agentclientprotocol/codex-acp is installed globally (npm install -g @agentclientprotocol/codex-acp) and Codex is authenticated."
