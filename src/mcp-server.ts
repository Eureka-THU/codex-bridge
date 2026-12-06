import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { CodexJobManager } from "./job-manager.js";

const manager = new CodexJobManager();

const server = new McpServer({
  name: "codex-bridge",
  version: "0.1.0",
});

function formatJsonContent(data: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
}

function formatErrorContent(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({ error: message }, null, 2),
      },
    ],
  };
}

server.tool(
  "codex_run",
  "Delegate a coding, debugging, review, research, image generation, GIF, or full-offload task to OpenAI Codex/GPT via ACP. Inherits ~/.codex skills, plugins, MCP servers, and memories. Waits up to wait_seconds (default 60s), then seamlessly returns a background job_id if still running.",
  {
    prompt: z.string().min(1).describe("Focused task brief for Codex, including file paths, acceptance criteria, and any design specs."),
    cwd: z.string().optional().describe("Absolute workspace directory path for Codex to operate in (defaults to current working directory)."),
    session_id: z.string().optional().describe("Existing Codex session/thread ID to resume or continue a multi-turn conversation."),
    additional_dirs: z.array(z.string()).optional().describe("Optional additional workspace directories Codex may access."),
    preset: z
      .enum(["develop", "debug", "review", "research", "image", "gif", "offload"])
      .optional()
      .describe("Optional workflow preset guiding Codex's execution style."),
    mode: z
      .enum(["read-only", "agent", "agent-full-access"])
      .optional()
      .describe("Sandbox/approval preset. Defaults to agent-full-access (or read-only for review preset)."),
    model: z
      .string()
      .optional()
      .describe("Optional Codex model ID (e.g., any model ID returned by codex_status, optionally with effort suffix like <model>[high])."),
    collaboration_mode: z
      .enum(["default", "plan"])
      .optional()
      .describe("Codex collaboration mode: default or plan."),
    wait_seconds: z
      .number()
      .int()
      .min(1)
      .max(300)
      .optional()
      .describe("Max seconds to wait synchronously before returning running status with job_id (default 60)."),
    max_summary_chars: z
      .number()
      .int()
      .min(400)
      .max(20000)
      .optional()
      .describe("Max summary characters returned to save coordinator context tokens (default 4000)."),
    images: z
      .array(z.string())
      .optional()
      .describe("Optional local image file paths (e.g., UI mockups or screenshots) to attach to the Codex prompt."),
  },
  async (args) => {
    try {
      const result = await manager.runTask(args);
      return formatJsonContent(result);
    } catch (err) {
      return formatErrorContent(err);
    }
  }
);

server.tool(
  "codex_wait",
  "Wait for a running background Codex job to complete (or return updated progress after wait_seconds).",
  {
    job_id: z.string().min(1).describe("The job_id returned by codex_run."),
    wait_seconds: z
      .number()
      .int()
      .min(1)
      .max(300)
      .optional()
      .describe("Seconds to wait before returning current status (default 60)."),
  },
  async ({ job_id, wait_seconds }) => {
    try {
      const result = await manager.waitJob(job_id, wait_seconds);
      return formatJsonContent(result);
    } catch (err) {
      return formatErrorContent(err);
    }
  }
);

server.tool(
  "codex_status",
  "Inspect a Codex job's live status and recent activity, or omit job_id to inspect ACP daemon health, available models, and recent jobs.",
  {
    job_id: z.string().optional().describe("Optional job_id to inspect. Omit for global ACP health and recent jobs."),
  },
  async ({ job_id }) => {
    try {
      const result = await manager.getStatus(job_id);
      return formatJsonContent(result);
    } catch (err) {
      return formatErrorContent(err);
    }
  }
);

server.tool(
  "codex_steer",
  "Send a steering instruction or follow-up prompt to an active or finished Codex job's session.",
  {
    job_id: z.string().min(1).describe("The job_id to steer or follow up on."),
    message: z.string().min(1).describe("Steering instruction or follow-up requirement."),
    wait_seconds: z
      .number()
      .int()
      .min(1)
      .max(300)
      .optional()
      .describe("Optional seconds to wait after sending the steering message."),
  },
  async ({ job_id, message, wait_seconds }) => {
    try {
      const result = await manager.steerJob(job_id, message, wait_seconds);
      return formatJsonContent(result);
    } catch (err) {
      return formatErrorContent(err);
    }
  }
);

server.tool(
  "codex_cancel",
  "Cancel an active background Codex job via ACP session/cancel.",
  {
    job_id: z.string().min(1).describe("The job_id to cancel."),
  },
  async ({ job_id }) => {
    try {
      const result = await manager.cancelJob(job_id);
      return formatJsonContent(result);
    } catch (err) {
      return formatErrorContent(err);
    }
  }
);

server.tool(
  "codex_sessions",
  "List or search existing Codex Desktop / ACP sessions so you can resume a project thread via codex_run(session_id=...).",
  {
    query: z.string().optional().describe("Case-insensitive filter matched against session title, cwd, or sessionId."),
    cwd: z.string().optional().describe("Optional working directory filter."),
    limit: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .describe("Maximum number of sessions to return (default 20)."),
  },
  async ({ query, cwd, limit }) => {
    try {
      const sessions = await manager.listSessions({ query, cwd, limit });
      return formatJsonContent({ count: sessions.length, sessions });
    } catch (err) {
      return formatErrorContent(err);
    }
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`[codex-bridge] fatal: ${err instanceof Error ? err.stack || err.message : String(err)}\n`);
  manager.dispose();
  process.exit(1);
});
