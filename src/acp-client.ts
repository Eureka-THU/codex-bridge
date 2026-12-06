import { ChildProcessWithoutNullStreams, execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { AgentMode } from "./presets.js";

export interface ContentBlockText {
  type: "text";
  text: string;
}

export interface ContentBlockImage {
  type: "image";
  mimeType: string;
  data: string;
}

export type PromptContentBlock = ContentBlockText | ContentBlockImage;

export interface AcpSessionInfo {
  sessionId: string;
  cwd: string;
  title?: string | null;
  updatedAt?: string | null;
  additionalDirectories?: string[];
}

export interface AcpModelOption {
  modelId?: string;
  value?: string;
  name?: string;
  description?: string | null;
}

export interface AcpConfigOption {
  id: string;
  name?: string;
  category?: string;
  currentValue?: string;
  options?: Array<{ value: string; name?: string; description?: string | null }>;
}

export interface AcpInitializeResult {
  protocolVersion: number;
  agentInfo?: { name?: string; title?: string; version?: string };
  agentCapabilities?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

export interface AcpSessionResult {
  sessionId: string;
  models?: {
    availableModels?: AcpModelOption[];
    currentModelId?: string;
  };
  modes?: {
    availableModes?: Array<{ id: string; name?: string; description?: string }>;
    currentModeId?: string;
  };
  configOptions?: AcpConfigOption[];
}

export interface AcpPromptResult {
  stopReason: string;
  usage?: {
    totalTokens?: number;
    inputTokens?: number;
    outputTokens?: number;
    thoughtTokens?: number | null;
    cachedReadTokens?: number | null;
    cachedWriteTokens?: number | null;
  } | null;
  _meta?: Record<string, unknown> | null;
}

export type SessionUpdateHandler = (update: Record<string, unknown>) => void;

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  method: string;
}

interface ResolvedCodexCommand {
  command: string;
  args: string[];
  source: string;
}

export function resolveCodexAcpCommand(): ResolvedCodexCommand {
  const explicit = process.env.CODEX_ACP_PATH?.trim();
  if (explicit) {
    if (explicit.endsWith(".js") || explicit.endsWith(".mjs")) {
      return { command: process.execPath, args: [explicit], source: `CODEX_ACP_PATH (${explicit})` };
    }
    return { command: explicit, args: [], source: `CODEX_ACP_PATH (${explicit})` };
  }

  // Windows global npm package entry (avoids .ps1/.cmd wrapper quoting issues)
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

  // POSIX global npm candidates
  const posixCandidates = [
    "/usr/local/lib/node_modules/@agentclientprotocol/codex-acp/dist/index.js",
    "/usr/lib/node_modules/@agentclientprotocol/codex-acp/dist/index.js",
    process.env.HOME
      ? path.join(process.env.HOME, ".npm-global/lib/node_modules/@agentclientprotocol/codex-acp/dist/index.js")
      : "",
  ].filter(Boolean);

  for (const candidate of posixCandidates) {
    if (fs.existsSync(candidate)) {
      return { command: process.execPath, args: [candidate], source: candidate };
    }
  }

  // Fallback to codex-acp on PATH or npx
  if (process.platform === "win32") {
    return {
      command: "cmd.exe",
      args: ["/c", "npx", "-y", "@agentclientprotocol/codex-acp"],
      source: "npx -y @agentclientprotocol/codex-acp",
    };
  }
  return {
    command: "codex-acp",
    args: [],
    source: "codex-acp (PATH)",
  };
}

let cachedCodexBinary: string | null | undefined = undefined;

/**
 * Resolve the Codex CLI binary path for `CODEX_PATH`.
 * On Windows, prefers the installed Codex Desktop (`OpenAI.Codex`) `codex.exe`
 * so newer ChatGPT account models (as configured in ~/.codex/config.toml) work seamlessly.
 */
export function resolveCodexBinaryPath(): string | undefined {
  const explicit = process.env.CODEX_PATH?.trim();
  if (explicit) return explicit;

  if (cachedCodexBinary !== undefined) {
    return cachedCodexBinary ?? undefined;
  }

  if (process.platform === "win32") {
    try {
      const loc = execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-Command",
          "(Get-AppxPackage OpenAI.Codex | Sort-Object Version -Descending | Select-Object -First 1).InstallLocation",
        ],
        { encoding: "utf8", timeout: 3000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }
      ).trim();
      if (loc) {
        const exePath = path.join(loc, "app", "resources", "codex.exe");
        if (fs.existsSync(exePath)) {
          cachedCodexBinary = exePath;
          return exePath;
        }
      }
    } catch {
      // Ignore PowerShell/Appx lookup failures and fall back to bundled binary
    }
  }

  cachedCodexBinary = null;
  return undefined;
}

export class AcpClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private initPromise: Promise<AcpInitializeResult> | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private buffer = "";
  private sessionListeners = new Map<string, Set<SessionUpdateHandler>>();
  private sessionModes = new Map<string, AgentMode>();

  public initResult: AcpInitializeResult | null = null;
  public lastSessionMeta: Pick<AcpSessionResult, "models" | "modes" | "configOptions"> | null = null;
  public resolvedSource: string | null = null;
  public codexBinarySource: string | null = null;

  constructor() {
    const cleanup = () => {
      this.dispose();
    };
    process.once("exit", cleanup);
    process.once("SIGINT", cleanup);
    process.once("SIGTERM", cleanup);
  }

  public isRunning(): boolean {
    return this.child !== null && !this.child.killed && this.child.exitCode === null;
  }

  public async ensureReady(): Promise<AcpInitializeResult> {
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

  private async startAndInitialize(): Promise<AcpInitializeResult> {
    this.dispose();
    const resolved = resolveCodexAcpCommand();
    this.resolvedSource = resolved.source;
    const codexBin = resolveCodexBinaryPath();
    this.codexBinarySource = codexBin ?? "bundled (@openai/codex)";

    const child = spawn(resolved.command, resolved.args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        ...(codexBin ? { CODEX_PATH: codexBin } : {}),
        INITIAL_AGENT_MODE: process.env.INITIAL_AGENT_MODE || "agent-full-access",
        NO_BROWSER: "1",
      },
      windowsHide: true,
    });

    this.child = child;
    this.buffer = "";

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      this.handleStdoutChunk(chunk);
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      // Never write to stdout; keep stderr concise for diagnostics only.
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

    const result = (await this.sendRequest("initialize", {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: {
        name: "agy-codex-bridge",
        version: "0.1.0",
      },
    })) as AcpInitializeResult;

    this.initResult = result;
    return result;
  }

  private handleStdoutChunk(chunk: string): void {
    this.buffer += chunk;
    let idx: number;
    while ((idx = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      this.handleMessage(msg);
    }
  }

  private handleMessage(msg: Record<string, unknown>): void {
    const hasId = typeof msg.id === "number" || typeof msg.id === "string";
    const hasMethod = typeof msg.method === "string";

    // Response to our outgoing request
    if (hasId && !hasMethod) {
      const id = Number(msg.id);
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      if (msg.error && typeof msg.error === "object") {
        const errObj = msg.error as { message?: string; code?: number; data?: unknown };
        const detail = errObj.data ? ` (${JSON.stringify(errObj.data)})` : "";
        pending.reject(
          new Error(`ACP ${pending.method} failed [${errObj.code ?? "?"}]: ${errObj.message ?? "Unknown error"}${detail}`)
        );
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // Server-to-client request (e.g., session/request_permission)
    if (hasId && hasMethod) {
      void this.handleServerRequest(msg.id as number | string, String(msg.method), (msg.params ?? {}) as Record<string, unknown>);
      return;
    }

    // Server-to-client notification (e.g., session/update)
    if (hasMethod) {
      this.handleNotification(String(msg.method), (msg.params ?? {}) as Record<string, unknown>);
    }
  }

  private async handleServerRequest(
    id: number | string,
    method: string,
    params: Record<string, unknown>
  ): Promise<void> {
    if (method === "session/request_permission") {
      const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
      const mode = this.sessionModes.get(sessionId) ?? "agent-full-access";
      const options = Array.isArray(params.options)
        ? (params.options as Array<{ optionId: string; kind?: string; name?: string }>)
        : [];
      const toolCall = (params.toolCall ?? {}) as Record<string, unknown>;
      const toolKind = typeof toolCall.kind === "string" ? toolCall.kind : "";

      let chosen: { optionId: string } | undefined;

      if (mode === "read-only" && ["edit", "delete", "move", "execute"].includes(toolKind)) {
        chosen = options.find((o) => o.kind === "reject_once" || o.kind === "reject_always");
      }

      if (!chosen) {
        chosen =
          options.find((o) => o.kind === "allow_always") ||
          options.find((o) => o.kind === "allow_once") ||
          options.find((o) => typeof o.kind === "string" && o.kind.startsWith("allow")) ||
          options[0];
      }

      if (chosen?.optionId) {
        this.sendRaw({
          jsonrpc: "2.0",
          id,
          result: {
            outcome: {
              outcome: "selected",
              optionId: chosen.optionId,
            },
          },
        });
      } else {
        this.sendRaw({
          jsonrpc: "2.0",
          id,
          result: {
            outcome: { outcome: "cancelled" },
          },
        });
      }
      return;
    }

    // Unsupported client method
    this.sendRaw({
      jsonrpc: "2.0",
      id,
      error: {
        code: -32601,
        message: `Method not implemented by agy-codex-bridge: ${method}`,
      },
    });
  }

  private handleNotification(method: string, params: Record<string, unknown>): void {
    if (method !== "session/update") return;
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
    const update = (params.update ?? params) as Record<string, unknown>;
    const listeners = this.sessionListeners.get(sessionId);
    if (!listeners) return;
    for (const listener of listeners) {
      try {
        listener(update);
      } catch {
        // Isolate listener errors
      }
    }
  }

  public subscribeSession(sessionId: string, handler: SessionUpdateHandler): () => void {
    let set = this.sessionListeners.get(sessionId);
    if (!set) {
      set = new Set();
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

  private sendRaw(payload: Record<string, unknown>): void {
    if (!this.child || !this.child.stdin.writable) {
      throw new Error("codex-acp process is not writable");
    }
    this.child.stdin.write(JSON.stringify(payload) + "\n");
  }

  private sendRequest(method: string, params: Record<string, unknown>): Promise<unknown> {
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
          params,
        });
      } catch (err) {
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private sendNotification(method: string, params: Record<string, unknown>): void {
    if (!this.child || !this.child.stdin.writable) return;
    this.sendRaw({
      jsonrpc: "2.0",
      method,
      params,
    });
  }

  public async newSession(cwd: string, additionalDirectories?: string[]): Promise<AcpSessionResult> {
    await this.ensureReady();
    const params: Record<string, unknown> = {
      cwd,
      mcpServers: [],
    };
    if (additionalDirectories && additionalDirectories.length > 0) {
      params._meta = { additionalDirectories };
    }
    const res = (await this.sendRequest("session/new", params)) as AcpSessionResult;
    this.lastSessionMeta = {
      models: res.models,
      modes: res.modes,
      configOptions: res.configOptions,
    };
    return res;
  }

  public async resumeSession(sessionId: string, cwd: string): Promise<AcpSessionResult> {
    await this.ensureReady();
    try {
      const res = (await this.sendRequest("session/resume", {
        sessionId,
        cwd,
        mcpServers: [],
      })) as AcpSessionResult;
      this.lastSessionMeta = {
        models: res.models,
        modes: res.modes,
        configOptions: res.configOptions,
      };
      return res;
    } catch {
      const res = (await this.sendRequest("session/load", {
        sessionId,
        cwd,
        mcpServers: [],
      })) as AcpSessionResult;
      return res;
    }
  }

  public async listSessions(cwd?: string): Promise<AcpSessionInfo[]> {
    await this.ensureReady();
    const params: Record<string, unknown> = {};
    if (cwd) params.cwd = cwd;
    const res = (await this.sendRequest("session/list", params)) as {
      sessions?: AcpSessionInfo[];
    };
    return Array.isArray(res?.sessions) ? res.sessions : [];
  }

  public async deleteSession(sessionId: string): Promise<void> {
    await this.ensureReady();
    await this.sendRequest("session/delete", { sessionId });
  }

  public async setMode(sessionId: string, modeId: AgentMode): Promise<void> {
    await this.ensureReady();
    this.sessionModes.set(sessionId, modeId);
    try {
      await this.sendRequest("session/set_mode", { sessionId, modeId });
    } catch {
      await this.sendRequest("session/set_config_option", {
        sessionId,
        configId: "mode",
        value: modeId,
      });
    }
  }

  public async setConfigOption(sessionId: string, configId: string, value: string): Promise<void> {
    await this.ensureReady();
    await this.sendRequest("session/set_config_option", {
      sessionId,
      configId,
      value,
    });
  }

  public async setModel(sessionId: string, modelId: string): Promise<void> {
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

  public async prompt(sessionId: string, prompt: PromptContentBlock[]): Promise<AcpPromptResult> {
    await this.ensureReady();
    return (await this.sendRequest("session/prompt", {
      sessionId,
      prompt,
    })) as AcpPromptResult;
  }

  public cancel(sessionId: string): void {
    this.sendNotification("session/cancel", { sessionId });
  }

  public dispose(): void {
    if (this.child) {
      const pid = this.child.pid;
      try {
        this.child.stdin.end();
      } catch {
        // ignore
      }
      if (process.platform === "win32" && pid) {
        try {
          spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: true,
          });
        } catch {
          // ignore
        }
      }
      try {
        this.child.kill();
        this.child.unref();
      } catch {
        // ignore
      }
      this.child = null;
    }
    this.initResult = null;
    for (const [, req] of this.pending) {
      req.reject(new Error("codex-acp client disposed"));
    }
    this.pending.clear();
  }
}
