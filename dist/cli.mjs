import { createRequire } from 'module'; const require = createRequire(import.meta.url);

// src/job-manager.ts
import fs2 from "node:fs";
import os from "node:os";
import path2 from "node:path";
import crypto from "node:crypto";

// src/acp-client.ts
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
function resolveCodexAcpCommand() {
  const explicit = process.env.CODEX_ACP_PATH?.trim();
  if (explicit) {
    if (explicit.endsWith(".js") || explicit.endsWith(".mjs")) {
      return { command: process.execPath, args: [explicit], source: `CODEX_ACP_PATH (${explicit})` };
    }
    return { command: explicit, args: [], source: `CODEX_ACP_PATH (${explicit})` };
  }
  if (process.platform === "win32" && process.env.APPDATA) {
    const winNpmEntry = path.join(
      process.env.APPDATA,
      "npm",
      "node_modules",
      "@agentclientprotocol",
      "codex-acp",
      "dist",
      "index.js"
    );
    if (fs.existsSync(winNpmEntry)) {
      return { command: process.execPath, args: [winNpmEntry], source: winNpmEntry };
    }
  }
  const posixCandidates = [
    "/usr/local/lib/node_modules/@agentclientprotocol/codex-acp/dist/index.js",
    "/usr/lib/node_modules/@agentclientprotocol/codex-acp/dist/index.js",
    process.env.HOME ? path.join(process.env.HOME, ".npm-global/lib/node_modules/@agentclientprotocol/codex-acp/dist/index.js") : ""
  ].filter(Boolean);
  for (const candidate of posixCandidates) {
    if (fs.existsSync(candidate)) {
      return { command: process.execPath, args: [candidate], source: candidate };
    }
  }
  if (process.platform === "win32") {
    return {
      command: "cmd.exe",
      args: ["/c", "npx", "-y", "@agentclientprotocol/codex-acp"],
      source: "npx -y @agentclientprotocol/codex-acp"
    };
  }
  return {
    command: "codex-acp",
    args: [],
    source: "codex-acp (PATH)"
  };
}
var cachedCodexBinary = void 0;
function resolveCodexBinaryPath() {
  const explicit = process.env.CODEX_PATH?.trim();
  if (explicit) return explicit;
  if (cachedCodexBinary !== void 0) {
    return cachedCodexBinary ?? void 0;
  }
  if (process.platform === "win32") {
    try {
      const loc = execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-Command",
          "(Get-AppxPackage OpenAI.Codex | Sort-Object Version -Descending | Select-Object -First 1).InstallLocation"
        ],
        { encoding: "utf8", timeout: 3e3, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }
      ).trim();
      if (loc) {
        const exePath = path.join(loc, "app", "resources", "codex.exe");
        if (fs.existsSync(exePath)) {
          cachedCodexBinary = exePath;
          return exePath;
        }
      }
    } catch {
    }
  }
  cachedCodexBinary = null;
  return void 0;
}
var AcpClient = class {
  child = null;
  initPromise = null;
  nextId = 1;
  pending = /* @__PURE__ */ new Map();
  buffer = "";
  sessionListeners = /* @__PURE__ */ new Map();
  sessionModes = /* @__PURE__ */ new Map();
  initResult = null;
  lastSessionMeta = null;
  resolvedSource = null;
  codexBinarySource = null;
  constructor() {
    const cleanup = () => {
      this.dispose();
    };
    process.once("exit", cleanup);
    process.once("SIGINT", cleanup);
    process.once("SIGTERM", cleanup);
  }
  isRunning() {
    return this.child !== null && !this.child.killed && this.child.exitCode === null;
  }
  async ensureReady() {
    if (this.initResult && this.isRunning()) {
      return this.initResult;
    }
    if (this.initPromise) {
      return this.initPromise;
    }
    this.initPromise = this.startAndInitialize().finally(() => {
      this.initPromise = null;
    });
    return this.initPromise;
  }
  async startAndInitialize() {
    this.dispose();
    const resolved = resolveCodexAcpCommand();
    this.resolvedSource = resolved.source;
    const codexBin = resolveCodexBinaryPath();
    this.codexBinarySource = codexBin ?? "bundled (@openai/codex)";
    const child = spawn(resolved.command, resolved.args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        ...codexBin ? { CODEX_PATH: codexBin } : {},
        INITIAL_AGENT_MODE: process.env.INITIAL_AGENT_MODE || "agent-full-access",
        NO_BROWSER: "1"
      },
      windowsHide: true
    });
    this.child = child;
    this.buffer = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      this.handleStdoutChunk(chunk);
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      if (process.env.CODEX_BRIDGE_DEBUG === "1") {
        process.stderr.write(`[codex-acp] ${chunk}`);
      }
    });
    child.on("exit", (code, signal) => {
      const err = new Error(`codex-acp exited (code=${String(code)}, signal=${String(signal)})`);
      for (const [, req] of this.pending) {
        req.reject(err);
      }
      this.pending.clear();
      this.child = null;
      this.initResult = null;
    });
    child.on("error", (err) => {
      for (const [, req] of this.pending) {
        req.reject(err);
      }
      this.pending.clear();
      this.child = null;
      this.initResult = null;
    });
    const result = await this.sendRequest("initialize", {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false
      },
      clientInfo: {
        name: "agy-codex-bridge",
        version: "0.1.0"
      }
    });
    this.initResult = result;
    return result;
  }
  handleStdoutChunk(chunk) {
    this.buffer += chunk;
    let idx;
    while ((idx = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      this.handleMessage(msg);
    }
  }
  handleMessage(msg) {
    const hasId = typeof msg.id === "number" || typeof msg.id === "string";
    const hasMethod = typeof msg.method === "string";
    if (hasId && !hasMethod) {
      const id = Number(msg.id);
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      if (msg.error && typeof msg.error === "object") {
        const errObj = msg.error;
        const detail = errObj.data ? ` (${JSON.stringify(errObj.data)})` : "";
        pending.reject(
          new Error(`ACP ${pending.method} failed [${errObj.code ?? "?"}]: ${errObj.message ?? "Unknown error"}${detail}`)
        );
      } else {
        pending.resolve(msg.result);
      }
      return;
    }
    if (hasId && hasMethod) {
      void this.handleServerRequest(msg.id, String(msg.method), msg.params ?? {});
      return;
    }
    if (hasMethod) {
      this.handleNotification(String(msg.method), msg.params ?? {});
    }
  }
  async handleServerRequest(id, method, params) {
    if (method === "session/request_permission") {
      const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
      const mode = this.sessionModes.get(sessionId) ?? "agent-full-access";
      const options = Array.isArray(params.options) ? params.options : [];
      const toolCall = params.toolCall ?? {};
      const toolKind = typeof toolCall.kind === "string" ? toolCall.kind : "";
      let chosen;
      if (mode === "read-only" && ["edit", "delete", "move", "execute"].includes(toolKind)) {
        chosen = options.find((o) => o.kind === "reject_once" || o.kind === "reject_always");
      }
      if (!chosen) {
        chosen = options.find((o) => o.kind === "allow_always") || options.find((o) => o.kind === "allow_once") || options.find((o) => typeof o.kind === "string" && o.kind.startsWith("allow")) || options[0];
      }
      if (chosen?.optionId) {
        this.sendRaw({
          jsonrpc: "2.0",
          id,
          result: {
            outcome: {
              outcome: "selected",
              optionId: chosen.optionId
            }
          }
        });
      } else {
        this.sendRaw({
          jsonrpc: "2.0",
          id,
          result: {
            outcome: { outcome: "cancelled" }
          }
        });
      }
      return;
    }
    this.sendRaw({
      jsonrpc: "2.0",
      id,
      error: {
        code: -32601,
        message: `Method not implemented by agy-codex-bridge: ${method}`
      }
    });
  }
  handleNotification(method, params) {
    if (method !== "session/update") return;
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
    const update = params.update ?? params;
    const listeners = this.sessionListeners.get(sessionId);
    if (!listeners) return;
    for (const listener of listeners) {
      try {
        listener(update);
      } catch {
      }
    }
  }
  subscribeSession(sessionId, handler) {
    let set = this.sessionListeners.get(sessionId);
    if (!set) {
      set = /* @__PURE__ */ new Set();
      this.sessionListeners.set(sessionId, set);
    }
    set.add(handler);
    return () => {
      const current = this.sessionListeners.get(sessionId);
      if (!current) return;
      current.delete(handler);
      if (current.size === 0) {
        this.sessionListeners.delete(sessionId);
      }
    };
  }
  sendRaw(payload) {
    if (!this.child || !this.child.stdin.writable) {
      throw new Error("codex-acp process is not writable");
    }
    this.child.stdin.write(JSON.stringify(payload) + "\n");
  }
  sendRequest(method, params) {
    if (!this.child || !this.child.stdin.writable) {
      return Promise.reject(new Error("codex-acp process is not running"));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      try {
        this.sendRaw({
          jsonrpc: "2.0",
          id,
          method,
          params
        });
      } catch (err) {
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }
  sendNotification(method, params) {
    if (!this.child || !this.child.stdin.writable) return;
    this.sendRaw({
      jsonrpc: "2.0",
      method,
      params
    });
  }
  async newSession(cwd, additionalDirectories) {
    await this.ensureReady();
    const params = {
      cwd,
      mcpServers: []
    };
    if (additionalDirectories && additionalDirectories.length > 0) {
      params._meta = { additionalDirectories };
    }
    const res = await this.sendRequest("session/new", params);
    this.lastSessionMeta = {
      models: res.models,
      modes: res.modes,
      configOptions: res.configOptions
    };
    return res;
  }
  async resumeSession(sessionId, cwd) {
    await this.ensureReady();
    try {
      const res = await this.sendRequest("session/resume", {
        sessionId,
        cwd,
        mcpServers: []
      });
      this.lastSessionMeta = {
        models: res.models,
        modes: res.modes,
        configOptions: res.configOptions
      };
      return res;
    } catch {
      const res = await this.sendRequest("session/load", {
        sessionId,
        cwd,
        mcpServers: []
      });
      return res;
    }
  }
  async listSessions(cwd) {
    await this.ensureReady();
    const params = {};
    if (cwd) params.cwd = cwd;
    const res = await this.sendRequest("session/list", params);
    return Array.isArray(res?.sessions) ? res.sessions : [];
  }
  async deleteSession(sessionId) {
    await this.ensureReady();
    await this.sendRequest("session/delete", { sessionId });
  }
  async setMode(sessionId, modeId) {
    await this.ensureReady();
    this.sessionModes.set(sessionId, modeId);
    try {
      await this.sendRequest("session/set_mode", { sessionId, modeId });
    } catch {
      await this.sendRequest("session/set_config_option", {
        sessionId,
        configId: "mode",
        value: modeId
      });
    }
  }
  async setConfigOption(sessionId, configId, value) {
    await this.ensureReady();
    await this.sendRequest("session/set_config_option", {
      sessionId,
      configId,
      value
    });
  }
  async setModel(sessionId, modelId) {
    await this.ensureReady();
    if (modelId.includes("[")) {
      try {
        await this.sendRequest("session/set_model", { sessionId, modelId });
        return;
      } catch {
        const baseModel = modelId.split("[")[0];
        await this.setConfigOption(sessionId, "model", baseModel);
        return;
      }
    }
    try {
      await this.setConfigOption(sessionId, "model", modelId);
    } catch {
      await this.sendRequest("session/set_model", { sessionId, modelId });
    }
  }
  async prompt(sessionId, prompt) {
    await this.ensureReady();
    return await this.sendRequest("session/prompt", {
      sessionId,
      prompt
    });
  }
  cancel(sessionId) {
    this.sendNotification("session/cancel", { sessionId });
  }
  dispose() {
    if (this.child) {
      const pid = this.child.pid;
      try {
        this.child.stdin.end();
      } catch {
      }
      if (process.platform === "win32" && pid) {
        try {
          spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: true
          });
        } catch {
        }
      }
      try {
        this.child.kill();
        this.child.unref();
      } catch {
      }
      this.child = null;
    }
    this.initResult = null;
    for (const [, req] of this.pending) {
      req.reject(new Error("codex-acp client disposed"));
    }
    this.pending.clear();
  }
};

// src/presets.ts
var PRESETS = {
  develop: {
    name: "develop",
    guidance: [
      "[Codex Bridge Preset: DEVELOP]",
      "Implement the requested changes cleanly, adhering to existing project conventions.",
      "Run relevant typechecks, builds, or tests to verify your changes.",
      "End with a concise summary: what changed, files modified/created, and verification results."
    ].join("\n")
  },
  debug: {
    name: "debug",
    guidance: [
      "[Codex Bridge Preset: DEBUG]",
      "Reproduce and diagnose the root cause before making edits.",
      "Apply the minimal, clean fix and verify with tests or reproduction checks.",
      "Report: root cause, fix applied, files touched, and verification output."
    ].join("\n")
  },
  review: {
    name: "review",
    defaultMode: "read-only",
    guidance: [
      "[Codex Bridge Preset: REVIEW]",
      "Perform a thorough, read-only code/architecture review.",
      "Do NOT modify files unless explicitly requested.",
      "Report findings ordered by severity with concrete file paths, line references, and actionable suggestions."
    ].join("\n")
  },
  research: {
    name: "research",
    guidance: [
      "[Codex Bridge Preset: RESEARCH]",
      "Use web search and/or your installed research skills/MCP tools to gather accurate, up-to-date findings.",
      "Synthesize clearly with concrete source URLs, key takeaways, and trade-offs. Avoid fluff."
    ].join("\n")
  },
  image: {
    name: "image",
    guidance: [
      "[Codex Bridge Preset: IMAGE]",
      "Use your native image generation capability (image_generation) to generate the requested visual asset.",
      "Save or locate the generated image file on disk and report the exact absolute local file path(s) clearly in your final response."
    ].join("\n")
  },
  gif: {
    name: "gif",
    guidance: [
      "[Codex Bridge Preset: GIF]",
      "Create the requested animated GIF cleanly (e.g., via Python Pillow/imageio/matplotlib, Playwright frame capture, or ffmpeg; you may also combine generated frames).",
      "Verify that the output .gif file exists, is non-empty, and has sensible dimensions/frame rate.",
      "Report the exact absolute local file path of the .gif in your final response."
    ].join("\n")
  },
  offload: {
    name: "offload",
    guidance: [
      "[Codex Bridge Preset: OFFLOAD]",
      "Execute this task end-to-end autonomously (research, scripting, drafting, coding, or asset generation).",
      "Return a clean, self-contained deliverable along with exact paths to any created or modified files so the coordinator can relay it directly."
    ].join("\n")
  }
};
function getPreset(preset) {
  if (!preset) return void 0;
  return PRESETS[preset];
}
function applyPresetToPrompt(prompt, preset) {
  const spec = getPreset(preset);
  if (!spec) return prompt;
  return `${spec.guidance}

---

${prompt}`;
}

// src/job-manager.ts
var ARTIFACT_EXTS = /* @__PURE__ */ new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".svg",
  ".mp4",
  ".pdf",
  ".pptx",
  ".docx"
]);
function clampWaitSeconds(val) {
  if (typeof val !== "number" || Number.isNaN(val)) return 60;
  return Math.max(1, Math.min(300, Math.floor(val)));
}
function clampMaxChars(val) {
  if (typeof val !== "number" || Number.isNaN(val)) return 4e3;
  return Math.max(400, Math.min(2e4, Math.floor(val)));
}
function detectImageMimeType(filePath) {
  const ext = path2.extname(filePath).toLowerCase();
  switch (ext) {
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".gif":
      return "image/gif";
    default:
      return "image/png";
  }
}
function getGeneratedImagesDir() {
  return path2.join(os.homedir(), ".codex", "generated_images");
}
function snapshotDirMtimes(dirPath) {
  const map = /* @__PURE__ */ new Map();
  try {
    if (!fs2.existsSync(dirPath)) return map;
    for (const entry of fs2.readdirSync(dirPath, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const full = path2.join(dirPath, entry.name);
      const st = fs2.statSync(full);
      map.set(full, st.mtimeMs);
    }
  } catch {
  }
  return map;
}
function collectArtifactPathsFromText(text, cwd, out) {
  const winRegex = /[A-Za-z]:[\\/][^\s"'`<>|*?]+?\.(?:png|jpe?g|webp|gif|svg|mp4|pdf|pptx|docx)/gi;
  const posixRegex = /(?:^|[\s(`"'])((?:\/|\.\/)[^\s"'`<>|*?]+?\.(?:png|jpe?g|webp|gif|svg|mp4|pdf|pptx|docx))/gi;
  for (const match of text.matchAll(winRegex)) {
    const candidate = match[0].replace(/[),.;:]+$/, "");
    if (fs2.existsSync(candidate)) {
      out.add(path2.resolve(candidate));
    }
  }
  for (const match of text.matchAll(posixRegex)) {
    const raw = match[1].replace(/[),.;:]+$/, "");
    const candidate = raw.startsWith("./") ? path2.resolve(cwd, raw) : raw;
    if (fs2.existsSync(candidate)) {
      out.add(path2.resolve(candidate));
    }
  }
}
var CodexJobManager = class {
  acp;
  jobs = /* @__PURE__ */ new Map();
  logDir;
  constructor(acp) {
    this.acp = acp ?? new AcpClient();
    this.logDir = path2.join(os.tmpdir(), "agy-codex-bridge-logs");
    fs2.mkdirSync(this.logDir, { recursive: true });
  }
  appendLog(logPath, line) {
    try {
      const ts = (/* @__PURE__ */ new Date()).toISOString();
      fs2.appendFileSync(logPath, `[${ts}] ${line}
`, "utf8");
    } catch {
    }
  }
  pushActivity(job, item) {
    const clean = item.trim().replace(/\s+/g, " ");
    if (!clean) return;
    if (job.recentActivity[job.recentActivity.length - 1] === clean) return;
    job.recentActivity.push(clean);
    if (job.recentActivity.length > 8) {
      job.recentActivity.shift();
    }
  }
  handleSessionUpdate(job, update) {
    const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";
    if (kind === "agent_message_chunk") {
      const content = update.content;
      if (content?.type === "text" && typeof content.text === "string") {
        job.finalText += content.text;
        this.appendLog(job.logPath, `TEXT: ${content.text}`);
      }
      return;
    }
    if (kind === "agent_thought_chunk") {
      const content = update.content;
      if (content?.type === "text" && typeof content.text === "string") {
        this.appendLog(job.logPath, `THOUGHT: ${content.text}`);
      }
      return;
    }
    if (kind === "tool_call" || kind === "tool_call_update") {
      if (kind === "tool_call") {
        job.toolsUsedCount += 1;
      }
      const title = typeof update.title === "string" ? update.title : "";
      const name = typeof update.name === "string" ? update.name : "";
      const status = typeof update.status === "string" ? update.status : "";
      const toolKind = typeof update.kind === "string" ? update.kind : "";
      const label = [name || toolKind || "tool", title, status ? `(${status})` : ""].filter(Boolean).join(" ");
      if (label) {
        this.pushActivity(job, label);
        this.appendLog(job.logPath, `${kind.toUpperCase()}: ${label}`);
      }
      if (Array.isArray(update.locations)) {
        for (const loc of update.locations) {
          if (typeof loc?.path === "string" && loc.path.trim()) {
            const p = loc.path.trim();
            if (["edit", "delete", "move"].includes(toolKind)) {
              job.filesChanged.add(p);
            }
            if (ARTIFACT_EXTS.has(path2.extname(p).toLowerCase()) && fs2.existsSync(p)) {
              job.artifacts.add(path2.resolve(p));
            }
          }
        }
      }
      if (Array.isArray(update.content)) {
        for (const item of update.content) {
          if (item?.type === "diff" && typeof item.path === "string" && item.path.trim()) {
            job.filesChanged.add(item.path.trim());
          } else if (item?.type === "content") {
            const inner = item.content;
            if (inner?.type === "text" && typeof inner.text === "string") {
              collectArtifactPathsFromText(inner.text, job.cwd, job.artifacts);
              this.appendLog(job.logPath, `TOOL_OUT: ${inner.text.slice(0, 1e3)}`);
            }
          }
        }
      }
      return;
    }
    if (kind === "usage_update") {
      job.tokenUsage = {
        used: update.used,
        size: update.size,
        ...update.cost ? { cost: update.cost } : {}
      };
      this.appendLog(job.logPath, `USAGE: ${JSON.stringify(job.tokenUsage)}`);
      return;
    }
    if (kind === "plan" || kind === "plan_update") {
      this.appendLog(job.logPath, `${kind.toUpperCase()}: ${JSON.stringify(update)}`);
    }
  }
  finalizeArtifacts(job) {
    const genDir = getGeneratedImagesDir();
    const after = snapshotDirMtimes(genDir);
    for (const [filePath, mtime] of after.entries()) {
      const prev = job.generatedImagesSnapshot.get(filePath);
      if (prev === void 0 || mtime > prev) {
        job.artifacts.add(filePath);
      }
    }
    collectArtifactPathsFromText(job.finalText, job.cwd, job.artifacts);
    for (const changed of job.filesChanged) {
      const abs = path2.isAbsolute(changed) ? changed : path2.resolve(job.cwd, changed);
      if (ARTIFACT_EXTS.has(path2.extname(abs).toLowerCase()) && fs2.existsSync(abs)) {
        job.artifacts.add(abs);
      }
    }
  }
  formatJob(job) {
    const end = job.finishedAt ?? Date.now();
    const elapsedSec = Number(((end - job.startedAt) / 1e3).toFixed(2));
    const rawSummary = job.finalText.trim();
    let summary = rawSummary;
    let summaryTruncated = false;
    if (summary.length > job.maxSummaryChars) {
      summary = `${summary.slice(0, job.maxSummaryChars)}

...[truncated; see full transcript at ${job.logPath}]`;
      summaryTruncated = true;
    }
    const res = {
      status: job.status,
      job_id: job.jobId,
      session_id: job.sessionId,
      cwd: job.cwd,
      mode: job.mode,
      ...job.model ? { model: job.model } : {},
      ...job.preset ? { preset: job.preset } : {},
      elapsed_sec: elapsedSec,
      ...job.stopReason ? { stop_reason: job.stopReason } : {},
      summary: summary || (job.status === "running" ? "Codex is still working in the background." : "(no text summary emitted)"),
      ...summaryTruncated ? { summary_truncated: true } : {},
      files_changed: Array.from(job.filesChanged),
      artifacts: Array.from(job.artifacts),
      tools_used_count: job.toolsUsedCount,
      ...job.status === "running" || job.recentActivity.length > 0 ? { recent_activity: [...job.recentActivity] } : {},
      ...job.tokenUsage ? { token_usage: job.tokenUsage } : {},
      log_path: job.logPath,
      ...job.error ? { error: job.error } : {}
    };
    if (job.status === "running") {
      res.hint = "Task is still running in the background. Use codex_wait(job_id) to wait for completion, codex_status(job_id) to inspect progress, codex_steer(job_id, message) to redirect, or codex_cancel(job_id) to abort.";
    }
    return res;
  }
  buildPromptBlocks(promptText, images) {
    const blocks = [{ type: "text", text: promptText }];
    if (!images || images.length === 0) return blocks;
    for (const imgPath of images) {
      const resolved = path2.resolve(imgPath);
      if (!fs2.existsSync(resolved)) {
        throw new Error(`Image file not found: ${imgPath}`);
      }
      const data = fs2.readFileSync(resolved).toString("base64");
      blocks.push({
        type: "image",
        mimeType: detectImageMimeType(resolved),
        data
      });
    }
    return blocks;
  }
  async runTask(opts) {
    const cwd = path2.resolve(opts.cwd?.trim() || process.cwd());
    if (!fs2.existsSync(cwd) || !fs2.statSync(cwd).isDirectory()) {
      throw new Error(`Working directory does not exist: ${cwd}`);
    }
    const presetSpec = getPreset(opts.preset);
    const mode = opts.mode ?? presetSpec?.defaultMode ?? "agent-full-access";
    const waitSeconds = clampWaitSeconds(opts.wait_seconds);
    const maxSummaryChars = clampMaxChars(opts.max_summary_chars);
    const sessionRes = opts.session_id ? await this.acp.resumeSession(opts.session_id, cwd) : await this.acp.newSession(cwd, opts.additional_dirs);
    const sessionId = sessionRes.sessionId;
    await this.acp.setMode(sessionId, mode);
    if (opts.model) {
      await this.acp.setModel(sessionId, opts.model);
    }
    if (opts.collaboration_mode) {
      await this.acp.setConfigOption(sessionId, "collaboration_mode", opts.collaboration_mode);
    }
    const finalPrompt = applyPresetToPrompt(opts.prompt, opts.preset);
    const promptBlocks = this.buildPromptBlocks(finalPrompt, opts.images);
    const jobId = `cdx_${crypto.randomBytes(5).toString("hex")}`;
    const logPath = path2.join(this.logDir, `${jobId}.log`);
    const job = {
      jobId,
      sessionId,
      cwd,
      mode,
      model: opts.model,
      preset: opts.preset,
      status: "running",
      startedAt: Date.now(),
      maxSummaryChars,
      logPath,
      finalText: "",
      filesChanged: /* @__PURE__ */ new Set(),
      artifacts: /* @__PURE__ */ new Set(),
      toolsUsedCount: 0,
      recentActivity: [],
      tokenUsage: null,
      generatedImagesSnapshot: snapshotDirMtimes(getGeneratedImagesDir()),
      completionPromise: Promise.resolve()
    };
    this.appendLog(
      logPath,
      `JOB START jobId=${jobId} sessionId=${sessionId} cwd=${cwd} mode=${mode} preset=${opts.preset ?? "none"} model=${opts.model ?? "default"}`
    );
    this.appendLog(logPath, `PROMPT:
${finalPrompt}`);
    const unsubscribe = this.acp.subscribeSession(sessionId, (update) => {
      this.handleSessionUpdate(job, update);
    });
    job.unsubscribe = unsubscribe;
    job.completionPromise = this.acp.prompt(sessionId, promptBlocks).then((res) => {
      job.stopReason = res?.stopReason;
      if (res?.usage) {
        job.tokenUsage = {
          ...job.tokenUsage ?? {},
          ...res.usage
        };
      }
      if (job.status === "running") {
        job.status = res?.stopReason === "cancelled" ? "cancelled" : "completed";
      }
      job.finishedAt = Date.now();
      this.finalizeArtifacts(job);
      this.appendLog(logPath, `JOB END status=${job.status} stopReason=${res?.stopReason ?? ""}`);
    }).catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      if (job.status === "running") {
        job.status = "failed";
      }
      job.error = message;
      job.finishedAt = Date.now();
      this.finalizeArtifacts(job);
      this.appendLog(logPath, `JOB ERROR: ${message}`);
    }).finally(() => {
      unsubscribe();
      job.unsubscribe = void 0;
    });
    this.jobs.set(jobId, job);
    return this.waitForJobOrTimeout(job, waitSeconds);
  }
  async waitForJobOrTimeout(job, waitSeconds) {
    if (job.status !== "running") {
      return this.formatJob(job);
    }
    await Promise.race([
      job.completionPromise,
      new Promise((resolve) => setTimeout(resolve, waitSeconds * 1e3))
    ]);
    return this.formatJob(job);
  }
  async waitJob(jobId, waitSeconds) {
    const job = this.jobs.get(jobId);
    if (!job) {
      throw new Error(`Unknown job_id: ${jobId}`);
    }
    return this.waitForJobOrTimeout(job, clampWaitSeconds(waitSeconds));
  }
  async getStatus(jobId) {
    if (jobId) {
      const job = this.jobs.get(jobId);
      if (!job) {
        throw new Error(`Unknown job_id: ${jobId}`);
      }
      return this.formatJob(job);
    }
    const init = await this.acp.ensureReady();
    const recentJobs = Array.from(this.jobs.values()).slice(-10).map((j) => ({
      job_id: j.jobId,
      session_id: j.sessionId,
      status: j.status,
      cwd: j.cwd,
      preset: j.preset,
      elapsed_sec: Number((((j.finishedAt ?? Date.now()) - j.startedAt) / 1e3).toFixed(2))
    }));
    return {
      acp_running: this.acp.isRunning(),
      acp_source: this.acp.resolvedSource,
      codex_binary_source: this.acp.codexBinarySource,
      agent_info: init.agentInfo,
      steering_supported: Boolean(init._meta?.steering?.supported),
      session_meta: this.acp.lastSessionMeta,
      active_and_recent_jobs: recentJobs
    };
  }
  async steerJob(jobId, message, waitSeconds) {
    const job = this.jobs.get(jobId);
    if (!job) {
      throw new Error(`Unknown job_id: ${jobId}`);
    }
    this.appendLog(job.logPath, `STEER: ${message}`);
    this.pushActivity(job, `steer: ${message.slice(0, 60)}`);
    if (job.status !== "running") {
      job.status = "running";
      job.finishedAt = void 0;
      job.error = void 0;
      const unsubscribe = this.acp.subscribeSession(job.sessionId, (update) => {
        this.handleSessionUpdate(job, update);
      });
      job.unsubscribe = unsubscribe;
      job.completionPromise = this.acp.prompt(job.sessionId, [{ type: "text", text: message }]).then((res) => {
        job.stopReason = res?.stopReason;
        if (job.status === "running") {
          job.status = res?.stopReason === "cancelled" ? "cancelled" : "completed";
        }
        job.finishedAt = Date.now();
        this.finalizeArtifacts(job);
      }).catch((err) => {
        job.status = "failed";
        job.error = err instanceof Error ? err.message : String(err);
        job.finishedAt = Date.now();
      }).finally(() => {
        unsubscribe();
        job.unsubscribe = void 0;
      });
      return this.waitForJobOrTimeout(job, clampWaitSeconds(waitSeconds ?? 60));
    }
    void this.acp.prompt(job.sessionId, [{ type: "text", text: message }]).catch((err) => {
      this.appendLog(job.logPath, `STEER ERROR: ${err instanceof Error ? err.message : String(err)}`);
    });
    if (typeof waitSeconds === "number") {
      return this.waitForJobOrTimeout(job, clampWaitSeconds(waitSeconds));
    }
    return this.formatJob(job);
  }
  async cancelJob(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) {
      throw new Error(`Unknown job_id: ${jobId}`);
    }
    if (job.status === "running") {
      this.appendLog(job.logPath, "CANCEL REQUESTED");
      this.acp.cancel(job.sessionId);
      job.status = "cancelled";
      job.finishedAt = Date.now();
    }
    return this.formatJob(job);
  }
  async listSessions(opts) {
    const all = await this.acp.listSessions(opts?.cwd);
    let filtered = all;
    if (opts?.query?.trim()) {
      const q = opts.query.trim().toLowerCase();
      filtered = all.filter(
        (s) => (s.title ?? "").toLowerCase().includes(q) || s.cwd.toLowerCase().includes(q) || s.sessionId.toLowerCase().includes(q)
      );
    }
    filtered.sort((a, b) => {
      const ta = a.updatedAt ? Date.parse(a.updatedAt) : 0;
      const tb = b.updatedAt ? Date.parse(b.updatedAt) : 0;
      return tb - ta;
    });
    const limit = Math.max(1, Math.min(100, opts?.limit ?? 20));
    return filtered.slice(0, limit);
  }
  async deleteSession(sessionId) {
    await this.acp.deleteSession(sessionId);
  }
  dispose() {
    this.acp.dispose();
  }
};

// src/cli.ts
function parseArgs(argv) {
  const [cmd = "help", ...rest] = argv;
  const flags = {};
  const positionals = [];
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq >= 0) {
        const key = token.slice(2, eq);
        const val = token.slice(eq + 1);
        flags[key] = flags[key] ?? [];
        flags[key].push(val);
      } else {
        const key = token.slice(2);
        const next = rest[i + 1];
        if (next !== void 0 && !next.startsWith("--")) {
          flags[key] = flags[key] ?? [];
          flags[key].push(next);
          i++;
        } else {
          flags[key] = flags[key] ?? [];
          flags[key].push("true");
        }
      }
    } else {
      positionals.push(token);
    }
  }
  return { cmd, flags, positionals };
}
function getOne(flags, key) {
  return flags[key]?.[0];
}
function printUsage() {
  const help = [
    "codex-bridge CLI (shared-core fallback for Antigravity swarm workers & scripts)",
    "",
    "Usage:",
    "  codex-bridge health",
    "  codex-bridge sessions [--query <text>] [--cwd <dir>] [--limit <n>]",
    "  codex-bridge run --prompt <text> [--cwd <dir>] [--session <id>] [--preset <name>]",
    "                   [--mode <read-only|agent|agent-full-access>] [--model <id>]",
    "                   [--wait <sec>] [--max-summary-chars <n>] [--image <path> ...]",
    "                   [--delete-after]"
  ].join("\n");
  process.stdout.write(help + "\n");
}
async function main() {
  const { cmd, flags } = parseArgs(process.argv.slice(2));
  const manager = new CodexJobManager();
  try {
    if (cmd === "help" || cmd === "--help" || cmd === "-h") {
      printUsage();
      return;
    }
    if (cmd === "health") {
      const status = await manager.getStatus();
      process.stdout.write(JSON.stringify(status, null, 2) + "\n");
      return;
    }
    if (cmd === "sessions") {
      const limitStr = getOne(flags, "limit");
      const sessions = await manager.listSessions({
        query: getOne(flags, "query"),
        cwd: getOne(flags, "cwd"),
        limit: limitStr ? Number(limitStr) : void 0
      });
      process.stdout.write(JSON.stringify({ count: sessions.length, sessions }, null, 2) + "\n");
      return;
    }
    if (cmd === "run") {
      const prompt = getOne(flags, "prompt");
      if (!prompt) {
        throw new Error("Missing required --prompt argument");
      }
      const waitStr = getOne(flags, "wait");
      const maxCharsStr = getOne(flags, "max-summary-chars");
      const result = await manager.runTask({
        prompt,
        cwd: getOne(flags, "cwd"),
        session_id: getOne(flags, "session"),
        preset: getOne(flags, "preset"),
        mode: getOne(flags, "mode"),
        model: getOne(flags, "model"),
        wait_seconds: waitStr ? Number(waitStr) : 300,
        max_summary_chars: maxCharsStr ? Number(maxCharsStr) : void 0,
        images: flags["image"]
      });
      if (flags["delete-after"]?.includes("true") && result.session_id) {
        await Promise.race([
          manager.deleteSession(result.session_id).catch(() => {
          }),
          new Promise((r) => setTimeout(r, 2e3))
        ]);
      }
      process.stdout.write(JSON.stringify(result, null, 2) + "\n");
      if (result.status === "failed") {
        process.exitCode = 1;
      }
      return;
    }
    throw new Error(`Unknown command: ${cmd}`);
  } finally {
    manager.dispose();
  }
}
main().then(() => {
  process.exit(process.exitCode ?? 0);
}).catch((err) => {
  process.stderr.write(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }) + "\n");
  process.exit(1);
});
