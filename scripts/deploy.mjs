import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const targetDir = path.join(os.homedir(), ".gemini", "config", "plugins", "codex-bridge");

const RUNTIME_ITEMS = [
  "plugin.json",
  "mcp_config.json",
  "LICENSE",
  "README.md",
  "README.zh-CN.md",
  "dist",
  "rules",
  "skills",
];

function ensureCleanDirectory(dest) {
  let stat;
  try {
    stat = fs.lstatSync(dest);
  } catch {
    fs.mkdirSync(dest, { recursive: true });
    return;
  }

  // Replace legacy symlink/junction with a real directory
  if (stat.isSymbolicLink()) {
    if (process.platform === "win32") {
      try {
        execFileSync("cmd.exe", ["/c", "rmdir", dest], { stdio: "ignore", windowsHide: true });
      } catch {
        fs.rmSync(dest, { recursive: true, force: true });
      }
    } else {
      fs.rmSync(dest, { recursive: true, force: true });
    }
    fs.mkdirSync(dest, { recursive: true });
    return;
  }

  if (!stat.isDirectory()) {
    fs.rmSync(dest, { force: true });
    fs.mkdirSync(dest, { recursive: true });
  }
}

fs.mkdirSync(path.dirname(targetDir), { recursive: true });
ensureCleanDirectory(targetDir);

for (const item of RUNTIME_ITEMS) {
  const src = path.join(repoRoot, item);
  if (!fs.existsSync(src)) {
    throw new Error(`Missing required plugin asset: ${src}`);
  }
  const dest = path.join(targetDir, item);
  fs.cpSync(src, dest, { recursive: true, force: true });
}

console.log(`Deployed codex-bridge plugin to ${targetDir}`);
