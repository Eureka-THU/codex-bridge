---
name: codex-bridge
description: Orchestrate OpenAI Codex/GPT via ACP (`codex_run`, `codex_wait`, `codex_status`, `codex_steer`, `codex_cancel`, `codex_sessions`) as Antigravity's coding, debugging, Codex-asset, research, image/GIF, and quota-offload subagent. Use whenever delegating development work, resuming Codex Desktop threads, leveraging ~/.codex skills/plugins/MCP, or running in GPT quota-offload mode.
---

# Codex Bridge Playbook

`codex-bridge` connects Antigravity (Gemini) to your local `@agentclientprotocol/codex-acp` runtime, inheriting `~/.codex` authentication, skills, plugins, MCP servers, `AGENTS.md`, and session history.

## 1. Tool Reference

| Tool | Purpose | Key Parameters |
| :--- | :--- | :--- |
| `codex_run` | Start a new Codex task or continue an existing `session_id` | `prompt`, `cwd`, `session_id`, `preset`, `mode`, `model`, `wait_seconds`, `images` |
| `codex_wait` | Wait for a background `running` job to finish or report progress | `job_id`, `wait_seconds` |
| `codex_status` | Check a specific `job_id`, or omit for ACP health + available models + recent jobs | `job_id?` |
| `codex_steer` | Send mid-flight steering or follow-up instructions to a job's session | `job_id`, `message`, `wait_seconds?` |
| `codex_cancel` | Cancel an active Codex job via ACP `session/cancel` | `job_id` |
| `codex_sessions` | Search/list Codex Desktop & ACP sessions for resumption | `query?`, `cwd?`, `limit?` |

## 2. Presets & Modes

- **Presets (`preset`)**:
  - `develop`: Clean implementation + test/build verification + concise summary.
  - `debug`: Root-cause diagnosis + minimal fix + verification.
  - `review`: Read-only code/architecture review (defaults `mode` to `read-only`).
  - `research`: Web search + installed research skills -> cited synthesis.
  - `image`: Native GPT `image_generation` -> returns local paths in `artifacts`.
  - `gif`: Python/Playwright/ffmpeg `.gif` creation -> returns `.gif` path in `artifacts`.
  - `offload`: End-to-end autonomous execution for Gemini quota conservation.
- **Modes (`mode`)**: Defaults to `agent-full-access` (auto-approves ACP permission requests). Override with `read-only` or `agent` when stricter boundaries are desired.

## 3. Writing High-Leverage Delegation Briefs

When Gemini designs a feature or UI and hands implementation to Codex:
1. Give Codex `cwd` (workspace root) and exact target file paths.
2. Specify the architecture/design decisions, aesthetic specs, copy, and acceptance tests clearly.
3. Attach reference screenshots or UI mockups via `images: ["/abs/path/to/spec.png"]`.
4. Ask Codex to run typecheck/build/tests and report only what changed and what passed.

## 4. Resuming Codex Desktop Sessions

Before starting fresh on a project Codex has previously worked on:
1. Call `codex_sessions({ query: "<project name or path>" })`.
2. Pass the matching `sessionId` and `cwd` into `codex_run({ session_id, cwd, prompt })`.
3. Codex resumes with its full prior thread context intact.

## 5. Handling Long Tasks & Steering

`codex_run` defaults to `wait_seconds: 60`. If Codex needs longer:
- It returns `status: "running"`, `job_id`, `recent_activity`, and `log_path`.
- Call `codex_wait({ job_id, wait_seconds: 120 })` to continue waiting, or `codex_steer({ job_id, message: "..." })` if you spot a wrong turn in `recent_activity`.
- Inspect `log_path` with `read_file` only if you need detailed debugging logs.

## 6. CLI Fallback (Scripts & Swarm Workers)

Swarm workers do not have MCP tools mounted. Run the shared-core CLI directly:
```bash
node "<PLUGIN_ROOT>/dist/cli.mjs" health
node "<PLUGIN_ROOT>/dist/cli.mjs" sessions --query "my-app" --limit 10
node "<PLUGIN_ROOT>/dist/cli.mjs" run --cwd "/path/to/repo" --preset develop --prompt "..."
```
