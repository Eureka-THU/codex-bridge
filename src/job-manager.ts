import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import {
  AcpClient,
  AcpPromptResult,
  AcpSessionInfo,
  PromptContentBlock,
} from "./acp-client.js";
import {
  AgentMode,
  TaskPreset,
  applyPresetToPrompt,
  getPreset,
} from "./presets.js";

export type JobStatus = "running" | "completed" | "failed" | "cancelled";

export interface RunTaskOptions {
  prompt: string;
  cwd?: string;
  session_id?: string;
  additional_dirs?: string[];
  preset?: TaskPreset;
  mode?: AgentMode;
  model?: string;
  collaboration_mode?: "default" | "plan";
  wait_seconds?: number;
  max_summary_chars?: number;
  images?: string[];
}

export interface CompactJobResult {
  status: JobStatus;
  job_id: string;
  session_id: string;
  cwd: string;
  mode: AgentMode;
  model?: string;
  preset?: TaskPreset;
  elapsed_sec: number;
  stop_reason?: string;
  summary: string;
  summary_truncated?: boolean;
  files_changed: string[];
  artifacts: string[];
  tools_used_count: number;
  recent_activity?: string[];
  token_usage?: Record<string, unknown> | null;
  log_path: string;
  error?: string;
  hint?: string;
}

interface JobRecord {
  jobId: string;
  sessionId: string;
  cwd: string;
  mode: AgentMode;
  model?: string;
  preset?: TaskPreset;
  status: JobStatus;
  startedAt: number;
  finishedAt?: number;
  maxSummaryChars: number;
  logPath: string;
  finalText: string;
  filesChanged: Set<string>;
  artifacts: Set<string>;
  toolsUsedCount: number;
  recentActivity: string[];
  tokenUsage: Record<string, unknown> | null;
  stopReason?: string;
  error?: string;
  generatedImagesSnapshot: Map<string, number>;
  completionPromise: Promise<void>;
  unsubscribe?: () => void;
}

const ARTIFACT_EXTS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".svg",
  ".mp4",
  ".pdf",
  ".pptx",
  ".docx",
]);

function clampWaitSeconds(val?: number): number {
  if (typeof val !== "number" || Number.isNaN(val)) return 60;
  return Math.max(1, Math.min(300, Math.floor(val)));
}

function clampMaxChars(val?: number): number {
  if (typeof val !== "number" || Number.isNaN(val)) return 4000;
  return Math.max(400, Math.min(20000, Math.floor(val)));
}

function detectImageMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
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

function getGeneratedImagesDir(): string {
  return path.join(os.homedir(), ".codex", "generated_images");
}

function snapshotDirMtimes(dirPath: string): Map<string, number> {
  const map = new Map<string, number>();
  try {
    if (!fs.existsSync(dirPath)) return map;
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const full = path.join(dirPath, entry.name);
      const st = fs.statSync(full);
      map.set(full, st.mtimeMs);
    }
  } catch {
    // ignore
  }
  return map;
}

function collectArtifactPathsFromText(text: string, cwd: string, out: Set<string>): void {
  // Match Windows or POSIX paths ending in known artifact extensions
  const winRegex = /[A-Za-z]:[\\/][^\s"'`<>|*?]+?\.(?:png|jpe?g|webp|gif|svg|mp4|pdf|pptx|docx)/gi;
  const posixRegex = /(?:^|[\s(`"'])((?:\/|\.\/)[^\s"'`<>|*?]+?\.(?:png|jpe?g|webp|gif|svg|mp4|pdf|pptx|docx))/gi;

  for (const match of text.matchAll(winRegex)) {
    const candidate = match[0].replace(/[),.;:]+$/, "");
    if (fs.existsSync(candidate)) {
      out.add(path.resolve(candidate));
    }
  }
  for (const match of text.matchAll(posixRegex)) {
    const raw = match[1].replace(/[),.;:]+$/, "");
    const candidate = raw.startsWith("./") ? path.resolve(cwd, raw) : raw;
    if (fs.existsSync(candidate)) {
      out.add(path.resolve(candidate));
    }
  }
}

export class CodexJobManager {
  private readonly acp: AcpClient;
  private readonly jobs = new Map<string, JobRecord>();
  private readonly logDir: string;

  constructor(acp?: AcpClient) {
    this.acp = acp ?? new AcpClient();
    this.logDir = path.join(os.tmpdir(), "agy-codex-bridge-logs");
    fs.mkdirSync(this.logDir, { recursive: true });
  }

  private appendLog(logPath: string, line: string): void {
    try {
      const ts = new Date().toISOString();
      fs.appendFileSync(logPath, `[${ts}] ${line}\n`, "utf8");
    } catch {
      // ignore logging failures
    }
  }

  private pushActivity(job: JobRecord, item: string): void {
    const clean = item.trim().replace(/\s+/g, " ");
    if (!clean) return;
    if (job.recentActivity[job.recentActivity.length - 1] === clean) return;
    job.recentActivity.push(clean);
    if (job.recentActivity.length > 8) {
      job.recentActivity.shift();
    }
  }

  private handleSessionUpdate(job: JobRecord, update: Record<string, unknown>): void {
    const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";

    if (kind === "agent_message_chunk") {
      const content = update.content as { type?: string; text?: string } | undefined;
      if (content?.type === "text" && typeof content.text === "string") {
        job.finalText += content.text;
        this.appendLog(job.logPath, `TEXT: ${content.text}`);
      }
      return;
    }

    if (kind === "agent_thought_chunk") {
      const content = update.content as { type?: string; text?: string } | undefined;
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
      const label = [name || toolKind || "tool", title, status ? `(${status})` : ""]
        .filter(Boolean)
        .join(" ");

      if (label) {
        this.pushActivity(job, label);
        this.appendLog(job.logPath, `${kind.toUpperCase()}: ${label}`);
      }

      if (Array.isArray(update.locations)) {
        for (const loc of update.locations as Array<{ path?: string }>) {
          if (typeof loc?.path === "string" && loc.path.trim()) {
            const p = loc.path.trim();
            if (["edit", "delete", "move"].includes(toolKind)) {
              job.filesChanged.add(p);
            }
            if (ARTIFACT_EXTS.has(path.extname(p).toLowerCase()) && fs.existsSync(p)) {
              job.artifacts.add(path.resolve(p));
            }
          }
        }
      }

      if (Array.isArray(update.content)) {
        for (const item of update.content as Array<Record<string, unknown>>) {
          if (item?.type === "diff" && typeof item.path === "string" && item.path.trim()) {
            job.filesChanged.add(item.path.trim());
          } else if (item?.type === "content") {
            const inner = item.content as { type?: string; text?: string } | undefined;
            if (inner?.type === "text" && typeof inner.text === "string") {
              collectArtifactPathsFromText(inner.text, job.cwd, job.artifacts);
              this.appendLog(job.logPath, `TOOL_OUT: ${inner.text.slice(0, 1000)}`);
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
        ...(update.cost ? { cost: update.cost } : {}),
      };
      this.appendLog(job.logPath, `USAGE: ${JSON.stringify(job.tokenUsage)}`);
      return;
    }

    if (kind === "plan" || kind === "plan_update") {
      this.appendLog(job.logPath, `${kind.toUpperCase()}: ${JSON.stringify(update)}`);
    }
  }

  private finalizeArtifacts(job: JobRecord): void {
    const genDir = getGeneratedImagesDir();
    const after = snapshotDirMtimes(genDir);
    for (const [filePath, mtime] of after.entries()) {
      const prev = job.generatedImagesSnapshot.get(filePath);
      if (prev === undefined || mtime > prev) {
        job.artifacts.add(filePath);
      }
    }
    collectArtifactPathsFromText(job.finalText, job.cwd, job.artifacts);
    for (const changed of job.filesChanged) {
      const abs = path.isAbsolute(changed) ? changed : path.resolve(job.cwd, changed);
      if (ARTIFACT_EXTS.has(path.extname(abs).toLowerCase()) && fs.existsSync(abs)) {
        job.artifacts.add(abs);
      }
    }
  }

  private formatJob(job: JobRecord): CompactJobResult {
    const end = job.finishedAt ?? Date.now();
    const elapsedSec = Number(((end - job.startedAt) / 1000).toFixed(2));
    const rawSummary = job.finalText.trim();
    let summary = rawSummary;
    let summaryTruncated = false;

    if (summary.length > job.maxSummaryChars) {
      summary = `${summary.slice(0, job.maxSummaryChars)}\n\n...[truncated; see full transcript at ${job.logPath}]`;
      summaryTruncated = true;
    }

    const res: CompactJobResult = {
      status: job.status,
      job_id: job.jobId,
      session_id: job.sessionId,
      cwd: job.cwd,
      mode: job.mode,
      ...(job.model ? { model: job.model } : {}),
      ...(job.preset ? { preset: job.preset } : {}),
      elapsed_sec: elapsedSec,
      ...(job.stopReason ? { stop_reason: job.stopReason } : {}),
      summary:
        summary ||
        (job.status === "running"
          ? "Codex is still working in the background."
          : "(no text summary emitted)"),
      ...(summaryTruncated ? { summary_truncated: true } : {}),
      files_changed: Array.from(job.filesChanged),
      artifacts: Array.from(job.artifacts),
      tools_used_count: job.toolsUsedCount,
      ...(job.status === "running" || job.recentActivity.length > 0
        ? { recent_activity: [...job.recentActivity] }
        : {}),
      ...(job.tokenUsage ? { token_usage: job.tokenUsage } : {}),
      log_path: job.logPath,
      ...(job.error ? { error: job.error } : {}),
    };

    if (job.status === "running") {
      res.hint =
        "Task is still running in the background. Use codex_wait(job_id) to wait for completion, codex_status(job_id) to inspect progress, codex_steer(job_id, message) to redirect, or codex_cancel(job_id) to abort.";
    }

    return res;
  }

  private buildPromptBlocks(promptText: string, images?: string[]): PromptContentBlock[] {
    const blocks: PromptContentBlock[] = [{ type: "text", text: promptText }];
    if (!images || images.length === 0) return blocks;

    for (const imgPath of images) {
      const resolved = path.resolve(imgPath);
      if (!fs.existsSync(resolved)) {
        throw new Error(`Image file not found: ${imgPath}`);
      }
      const data = fs.readFileSync(resolved).toString("base64");
      blocks.push({
        type: "image",
        mimeType: detectImageMimeType(resolved),
        data,
      });
    }
    return blocks;
  }

  public async runTask(opts: RunTaskOptions): Promise<CompactJobResult> {
    const cwd = path.resolve(opts.cwd?.trim() || process.cwd());
    if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
      throw new Error(`Working directory does not exist: ${cwd}`);
    }

    const presetSpec = getPreset(opts.preset);
    const mode: AgentMode = opts.mode ?? presetSpec?.defaultMode ?? "agent-full-access";
    const waitSeconds = clampWaitSeconds(opts.wait_seconds);
    const maxSummaryChars = clampMaxChars(opts.max_summary_chars);

    const sessionRes = opts.session_id
      ? await this.acp.resumeSession(opts.session_id, cwd)
      : await this.acp.newSession(cwd, opts.additional_dirs);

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
    const logPath = path.join(this.logDir, `${jobId}.log`);

    const job: JobRecord = {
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
      filesChanged: new Set<string>(),
      artifacts: new Set<string>(),
      toolsUsedCount: 0,
      recentActivity: [],
      tokenUsage: null,
      generatedImagesSnapshot: snapshotDirMtimes(getGeneratedImagesDir()),
      completionPromise: Promise.resolve(),
    };

    this.appendLog(
      logPath,
      `JOB START jobId=${jobId} sessionId=${sessionId} cwd=${cwd} mode=${mode} preset=${opts.preset ?? "none"} model=${opts.model ?? "default"}`
    );
    this.appendLog(logPath, `PROMPT:\n${finalPrompt}`);

    const unsubscribe = this.acp.subscribeSession(sessionId, (update) => {
      this.handleSessionUpdate(job, update);
    });
    job.unsubscribe = unsubscribe;

    job.completionPromise = this.acp
      .prompt(sessionId, promptBlocks)
      .then((res: AcpPromptResult) => {
        job.stopReason = res?.stopReason;
        if (res?.usage) {
          job.tokenUsage = {
            ...(job.tokenUsage ?? {}),
            ...res.usage,
          };
        }
        if (job.status === "running") {
          job.status = res?.stopReason === "cancelled" ? "cancelled" : "completed";
        }
        job.finishedAt = Date.now();
        this.finalizeArtifacts(job);
        this.appendLog(logPath, `JOB END status=${job.status} stopReason=${res?.stopReason ?? ""}`);
      })
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        if (job.status === "running") {
          job.status = "failed";
        }
        job.error = message;
        job.finishedAt = Date.now();
        this.finalizeArtifacts(job);
        this.appendLog(logPath, `JOB ERROR: ${message}`);
      })
      .finally(() => {
        unsubscribe();
        job.unsubscribe = undefined;
      });

    this.jobs.set(jobId, job);

    return this.waitForJobOrTimeout(job, waitSeconds);
  }

  private async waitForJobOrTimeout(job: JobRecord, waitSeconds: number): Promise<CompactJobResult> {
    if (job.status !== "running") {
      return this.formatJob(job);
    }

    await Promise.race([
      job.completionPromise,
      new Promise<void>((resolve) => setTimeout(resolve, waitSeconds * 1000)),
    ]);

    return this.formatJob(job);
  }

  public async waitJob(jobId: string, waitSeconds?: number): Promise<CompactJobResult> {
    const job = this.jobs.get(jobId);
    if (!job) {
      throw new Error(`Unknown job_id: ${jobId}`);
    }
    return this.waitForJobOrTimeout(job, clampWaitSeconds(waitSeconds));
  }

  public async getStatus(jobId?: string): Promise<Record<string, unknown>> {
    if (jobId) {
      const job = this.jobs.get(jobId);
      if (!job) {
        throw new Error(`Unknown job_id: ${jobId}`);
      }
      return this.formatJob(job) as unknown as Record<string, unknown>;
    }

    const init = await this.acp.ensureReady();
    const recentJobs = Array.from(this.jobs.values())
      .slice(-10)
      .map((j) => ({
        job_id: j.jobId,
        session_id: j.sessionId,
        status: j.status,
        cwd: j.cwd,
        preset: j.preset,
        elapsed_sec: Number((((j.finishedAt ?? Date.now()) - j.startedAt) / 1000).toFixed(2)),
      }));

    return {
      acp_running: this.acp.isRunning(),
      acp_source: this.acp.resolvedSource,
      codex_binary_source: this.acp.codexBinarySource,
      agent_info: init.agentInfo,
      steering_supported: Boolean((init._meta?.steering as { supported?: boolean } | undefined)?.supported),
      session_meta: this.acp.lastSessionMeta,
      active_and_recent_jobs: recentJobs,
    };
  }

  public async steerJob(
    jobId: string,
    message: string,
    waitSeconds?: number
  ): Promise<CompactJobResult> {
    const job = this.jobs.get(jobId);
    if (!job) {
      throw new Error(`Unknown job_id: ${jobId}`);
    }
    this.appendLog(job.logPath, `STEER: ${message}`);
    this.pushActivity(job, `steer: ${message.slice(0, 60)}`);

    // If previous turn already ended, reopen a turn on the same sessionId
    if (job.status !== "running") {
      job.status = "running";
      job.finishedAt = undefined;
      job.error = undefined;
      const unsubscribe = this.acp.subscribeSession(job.sessionId, (update) => {
        this.handleSessionUpdate(job, update);
      });
      job.unsubscribe = unsubscribe;
      job.completionPromise = this.acp
        .prompt(job.sessionId, [{ type: "text", text: message }])
        .then((res) => {
          job.stopReason = res?.stopReason;
          if (job.status === "running") {
            job.status = res?.stopReason === "cancelled" ? "cancelled" : "completed";
          }
          job.finishedAt = Date.now();
          this.finalizeArtifacts(job);
        })
        .catch((err) => {
          job.status = "failed";
          job.error = err instanceof Error ? err.message : String(err);
          job.finishedAt = Date.now();
        })
        .finally(() => {
          unsubscribe();
          job.unsubscribe = undefined;
        });
      return this.waitForJobOrTimeout(job, clampWaitSeconds(waitSeconds ?? 60));
    }

    // While running, send steering prompt directly to the active session
    void this.acp.prompt(job.sessionId, [{ type: "text", text: message }]).catch((err) => {
      this.appendLog(job.logPath, `STEER ERROR: ${err instanceof Error ? err.message : String(err)}`);
    });

    if (typeof waitSeconds === "number") {
      return this.waitForJobOrTimeout(job, clampWaitSeconds(waitSeconds));
    }
    return this.formatJob(job);
  }

  public async cancelJob(jobId: string): Promise<CompactJobResult> {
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

  public async listSessions(opts?: {
    query?: string;
    cwd?: string;
    limit?: number;
  }): Promise<AcpSessionInfo[]> {
    const all = await this.acp.listSessions(opts?.cwd);
    let filtered = all;
    if (opts?.query?.trim()) {
      const q = opts.query.trim().toLowerCase();
      filtered = all.filter(
        (s) =>
          (s.title ?? "").toLowerCase().includes(q) ||
          s.cwd.toLowerCase().includes(q) ||
          s.sessionId.toLowerCase().includes(q)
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

  public async deleteSession(sessionId: string): Promise<void> {
    await this.acp.deleteSession(sessionId);
  }

  public dispose(): void {
    this.acp.dispose();
  }
}
