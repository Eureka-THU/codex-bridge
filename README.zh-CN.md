# codex-bridge

基于 [Agent Client Protocol (ACP)](https://agentclientprotocol.com/) 与 `@agentclientprotocol/codex-acp` 构建的 Antigravity 插件及 MCP/CLI 桥接器，让 **Antigravity (Gemini)** 能够直接调度本地 **OpenAI Codex / GPT** 作为工程执行与能力扩展 subagent。

[English README](README.md)

## 核心特性

- **强强分工协作**：Gemini 负责与你沟通、头脑风暴、文案撰写以及前端/UI/PPT 等审美设计；重代码实现、调试修复、测试重构以及 Codex 既有项目维护交给 Codex/GPT。
- **零迁移复用 Codex 全量资产**：通过 `codex-acp` 直接继承 `~/.codex` 中的登录态、Skills、Plugins、MCP、Memories 与 `AGENTS.md`。
- **完整会话互通**：支持 `codex_sessions` 检索 Codex 桌面端历史会话，并通过 `codex_run(session_id=...)` 直接续接原线程上下文。
- **同步/异步自适应 + 极省上下文**：默认等待 60 秒；超时自动转后台任务并返回 `job_id`，支持 `codex_wait`、`codex_status`、`codex_steer`（中途纠偏）和 `codex_cancel`。回传结果只保留精简摘要、变更文件、产物路径与本地日志路径 `log_path`。
- **GPT 扩展能力与省额度模式**：内置 `develop`、`debug`、`review`、`research`（联网调研）、`image`（GPT 原生生图）、`gif`（动效/GIF 生成）与 `offload`（一键省 Gemini 额度薄调度模式）。

## 安装与实时同步

1. 确保已全局安装 `@agentclientprotocol/codex-acp` 并完成 Codex 登录认证：
   ```bash
   npm install -g @agentclientprotocol/codex-acp
   ```
2. 在仓库根目录运行安装脚本（自动构建并将运行时文件同步到 `~/.gemini/config/plugins/codex-bridge`）：

**Windows (PowerShell):**
```powershell
.\scripts\install.ps1
```

**macOS / Linux:**
```bash
chmod +x scripts/install.sh
./scripts/install.sh
```

之后只要在源码目录修改代码或从 GitHub 拉取更新，执行一条 `npm run deploy` 即可完成构建并同步到 Antigravity 插件目录。

## 开发与自检

```bash
npm run typecheck
npm run build
npm test
```
