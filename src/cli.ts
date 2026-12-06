import { CodexJobManager } from "./job-manager.js";
import { AgentMode, TaskPreset } from "./presets.js";

function parseArgs(argv: string[]): { cmd: string; flags: Record<string, string[]>; positionals: string[] } {
  const [cmd = "help", ...rest] = argv;
  const flags: Record<string, string[]> = {};
  const positionals: string[] = [];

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
        if (next !== undefined && !next.startsWith("--")) {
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

function getOne(flags: Record<string, string[]>, key: string): string | undefined {
  return flags[key]?.[0];
}

function printUsage(): void {
  const help = [
    "codex-bridge CLI (shared-core fallback for Antigravity swarm workers & scripts)",
    "",
    "Usage:",
    "  codex-bridge health",
    "  codex-bridge sessions [--query <text>] [--cwd <dir>] [--limit <n>]",
    "  codex-bridge run --prompt <text> [--cwd <dir>] [--session <id>] [--preset <name>]",
    "                   [--mode <read-only|agent|agent-full-access>] [--model <id>]",
    "                   [--wait <sec>] [--max-summary-chars <n>] [--image <path> ...]",
    "                   [--delete-after]",
  ].join("\n");
  process.stdout.write(help + "\n");
}

async function main(): Promise<void> {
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
        limit: limitStr ? Number(limitStr) : undefined,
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
        preset: getOne(flags, "preset") as TaskPreset | undefined,
        mode: getOne(flags, "mode") as AgentMode | undefined,
        model: getOne(flags, "model"),
        wait_seconds: waitStr ? Number(waitStr) : 300,
        max_summary_chars: maxCharsStr ? Number(maxCharsStr) : undefined,
        images: flags["image"],
      });

      if (flags["delete-after"]?.includes("true") && result.session_id) {
        await Promise.race([
          manager.deleteSession(result.session_id).catch(() => {}),
          new Promise((r) => setTimeout(r, 2000)),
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

main()
  .then(() => {
    process.exit(process.exitCode ?? 0);
  })
  .catch((err) => {
    process.stderr.write(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }) + "\n");
    process.exit(1);
  });
