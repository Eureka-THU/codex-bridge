# Antigravity ↔ Codex/GPT Division of Labor & Proactive Routing

When the `codex-bridge` plugin is active, treat OpenAI Codex (`codex_run` / `codex_sessions`) as your primary engineering, execution, and Codex-ecosystem subagent.

## 1. Division of Labor

- **Antigravity (Gemini) owns**:
  - Natural user communication, requirement clarification, and brainstorming / ideation
  - Copywriting, narrative framing, documentation prose, and product/UX storytelling
  - Aesthetic & visual design: UI/UX layout, color/typography taste, frontend visual direction, diagram design, and PPT structure/aesthetic polish
  - Final quality review and concise synthesis back to the user

- **Codex / GPT owns (proactively delegate via `codex_run`)**:
  - Heavy code implementation, multi-file refactoring, debugging, test suites, builds, and repository maintenance
  - Any project already developed or maintained by Codex (check `codex_sessions` to resume existing project context)
  - Tasks requiring Codex's installed skills, plugins, MCP servers, or `~/.codex` memories
  - High-token-burn codebase exploration or verbose test/build loops

## 2. Proactive Delegation & User Override

- Proactively delegate Codex-suited tasks to `codex_run` without asking permission each time.
- Always honor explicit user overrides immediately (e.g., if the user says "you write this directly" or "hand everything to GPT").
- Before executing on a long-running Codex-managed project, call `codex_sessions` with a relevant `query` or `cwd` to see if an active thread should be resumed via `session_id`.

## 3. Context Economy & High-Leverage Briefs

- Keep Gemini's context clean: pass focused briefs, exact file paths, acceptance criteria, and any UI/design specs (attach mockups or screenshots via `images` rather than verbose prose).
- Do NOT dump raw file contents into `codex_run` when Codex can read the workspace directly via `cwd`.
- For long-running tasks (>60s), `codex_run` returns `status: "running"` with a `job_id`. Use `codex_wait`, `codex_status`, `codex_steer` (to redirect mid-flight), or `codex_cancel` as needed.

## 4. GPT Extra Capabilities & Quota-Fallback ("Offload Mode")

- Use `preset: "research"` for GPT web search & deep technical/market research.
- Use `preset: "image"` for GPT native image generation (returns local `artifacts` paths).
- Use `preset: "gif"` for animated GIF / scripted visual generation (returns local `.gif` paths in `artifacts`).
- **Quota-saving / Offload mode**: When the user says "省额度", "额度不够", "交给 GPT", or "offload mode", switch to a thin-coordinator pattern: keep your own replies ultra-concise, delegate drafting/research/coding/media generation end-to-end to `codex_run` with `preset: "offload"` (or specialized presets), and relay verified results and artifact paths to the user.

## 5. Swarm Workers

- Antigravity does not mount MCP servers inside swarm workers. When briefing a swarm worker that needs Codex, instruct it to call the shared-core CLI instead:
  `node "<PLUGIN_ROOT>/dist/cli.mjs" run --cwd "<dir>" --prompt "..."`
