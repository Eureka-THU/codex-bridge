export type TaskPreset =
  | "develop"
  | "debug"
  | "review"
  | "research"
  | "image"
  | "gif"
  | "offload";

export type AgentMode = "read-only" | "agent" | "agent-full-access";

export interface PresetSpec {
  name: TaskPreset;
  defaultMode?: AgentMode;
  guidance: string;
}

const PRESETS: Record<TaskPreset, PresetSpec> = {
  develop: {
    name: "develop",
    guidance: [
      "[Codex Bridge Preset: DEVELOP]",
      "Implement the requested changes cleanly, adhering to existing project conventions.",
      "Run relevant typechecks, builds, or tests to verify your changes.",
      "End with a concise summary: what changed, files modified/created, and verification results.",
    ].join("\n"),
  },
  debug: {
    name: "debug",
    guidance: [
      "[Codex Bridge Preset: DEBUG]",
      "Reproduce and diagnose the root cause before making edits.",
      "Apply the minimal, clean fix and verify with tests or reproduction checks.",
      "Report: root cause, fix applied, files touched, and verification output.",
    ].join("\n"),
  },
  review: {
    name: "review",
    defaultMode: "read-only",
    guidance: [
      "[Codex Bridge Preset: REVIEW]",
      "Perform a thorough, read-only code/architecture review.",
      "Do NOT modify files unless explicitly requested.",
      "Report findings ordered by severity with concrete file paths, line references, and actionable suggestions.",
    ].join("\n"),
  },
  research: {
    name: "research",
    guidance: [
      "[Codex Bridge Preset: RESEARCH]",
      "Use web search and/or your installed research skills/MCP tools to gather accurate, up-to-date findings.",
      "Synthesize clearly with concrete source URLs, key takeaways, and trade-offs. Avoid fluff.",
    ].join("\n"),
  },
  image: {
    name: "image",
    guidance: [
      "[Codex Bridge Preset: IMAGE]",
      "Use your native image generation capability (image_generation) to generate the requested visual asset.",
      "Save or locate the generated image file on disk and report the exact absolute local file path(s) clearly in your final response.",
    ].join("\n"),
  },
  gif: {
    name: "gif",
    guidance: [
      "[Codex Bridge Preset: GIF]",
      "Create the requested animated GIF cleanly (e.g., via Python Pillow/imageio/matplotlib, Playwright frame capture, or ffmpeg; you may also combine generated frames).",
      "Verify that the output .gif file exists, is non-empty, and has sensible dimensions/frame rate.",
      "Report the exact absolute local file path of the .gif in your final response.",
    ].join("\n"),
  },
  offload: {
    name: "offload",
    guidance: [
      "[Codex Bridge Preset: OFFLOAD]",
      "Execute this task end-to-end autonomously (research, scripting, drafting, coding, or asset generation).",
      "Return a clean, self-contained deliverable along with exact paths to any created or modified files so the coordinator can relay it directly.",
    ].join("\n"),
  },
};

export function getPreset(preset?: TaskPreset): PresetSpec | undefined {
  if (!preset) return undefined;
  return PRESETS[preset];
}

export function applyPresetToPrompt(prompt: string, preset?: TaskPreset): string {
  const spec = getPreset(preset);
  if (!spec) return prompt;
  return `${spec.guidance}\n\n---\n\n${prompt}`;
}
