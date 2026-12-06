import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const mcpEntry = path.join(repoRoot, "dist", "mcp-server.mjs");
const cliEntry = path.join(repoRoot, "dist", "cli.mjs");

function runNodeJson(args, timeoutMs = 45000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: repoRoot,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Timeout running ${args.join(" ")}\nstderr: ${stderr}`));
    }, timeoutMs);

    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`Exit ${code} for ${args.join(" ")}\nstderr: ${stderr}\nstdout: ${stdout}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout));
      } catch (err) {
        reject(new Error(`Invalid JSON output: ${err}\nstdout: ${stdout}`));
      }
    });
  });
}

async function testMcpToolsList() {
  console.log("[Test A] Verifying MCP stdio initialize & tools/list...");
  const child = spawn(process.execPath, [mcpEntry], {
    cwd: repoRoot,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });

  const tools = await new Promise((resolve, reject) => {
    let buf = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`MCP test timed out. stderr=${stderr}`));
    }, 10000);

    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.stdout.on("data", (d) => {
      buf += d.toString();
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id === 1) {
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n");
        } else if (msg.id === 2) {
          clearTimeout(timer);
          child.kill();
          resolve(msg.result?.tools ?? []);
        }
      }
    });

    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "smoke-test", version: "0.1.0" },
        },
      }) + "\n"
    );
  });

  const names = tools.map((t) => t.name).sort();
  assert.deepEqual(names, [
    "codex_cancel",
    "codex_run",
    "codex_sessions",
    "codex_status",
    "codex_steer",
    "codex_wait",
  ]);
  console.log("[Test A] PASS - All 6 MCP tools registered:", names.join(", "));
}

async function testCliSessions() {
  console.log("[Test B] Verifying Codex ACP session/list via CLI...");
  const res = await runNodeJson([cliEntry, "sessions", "--limit", "5"], 20000);
  assert.equal(typeof res.count, "number");
  assert.ok(Array.isArray(res.sessions));
  console.log(`[Test B] PASS - Listed ${res.count} session(s) from Codex.`);
}

async function testLiveCodexRun() {
  console.log("[Test C] Verifying live Codex ACP read-only run + session cleanup...");
  const res = await runNodeJson(
    [
      cliEntry,
      "run",
      "--cwd",
      repoRoot,
      "--mode",
      "read-only",
      "--wait",
      "60",
      "--delete-after",
      "--prompt",
      "Reply with exactly CODEX_BRIDGE_OK and nothing else.",
    ],
    75000
  );
  assert.equal(res.status, "completed", `Expected completed, got ${res.status}: ${res.error ?? res.summary}`);
  assert.ok(
    res.summary.includes("CODEX_BRIDGE_OK"),
    `Expected summary to include CODEX_BRIDGE_OK, got: ${res.summary}`
  );
  assert.ok(fs.existsSync(res.log_path), `Expected log_path to exist: ${res.log_path}`);
  console.log(`[Test C] PASS - Codex replied in ${res.elapsed_sec}s; log saved at ${res.log_path}`);
}

await testMcpToolsList();
await testCliSessions();
await testLiveCodexRun();
console.log("ALL SMOKE TESTS PASSED.");
