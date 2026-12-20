/**
 * Per-harness screen rules. Adapted from herdr's detection manifests
 * (src/detect/manifests/{claude,codex,antigravity}.toml,
 * https://github.com/herdrdev/herdr, Apache-2.0), simplified and
 * rewritten as JavaScript regexes.
 *
 * Modified from herdr (Apache-2.0) by Yaqi Hou, 2026: rewritten from herdr's
 * TOML manifests. See NOTICE.
 */
import type { Harness } from "../types.ts";
import type { Detection, Rule, Screen } from "./engine.ts";
import { detect, regionText } from "./engine.ts";

const NAV_HINTS = [
  { contains: ["tab/arrow keys to navigate"] },
  { contains: ["arrow keys to navigate"] },
  { contains: ["arrows to navigate"] },
  { contains: ["↑/↓ to navigate"] },
  { contains: ["↑↓ to navigate"] },
];

export const CLAUDE_RULES: Rule[] = [
  {
    id: "osc_title_working",
    state: "working",
    priority: 1100,
    region: "title",
    regex: [/^[⠀-⣿◐-◓] /u],
  },
  {
    id: "transcript_viewer",
    state: "unknown",
    priority: 1000,
    region: "bottom:3",
    contains: ["showing detailed transcript"],
  },
  {
    id: "live_blocked_form",
    state: "blocked",
    priority: 980,
    region: "after_rule",
    contains: ["esc to cancel"],
    any: [{ contains: ["enter to confirm"] }, { contains: ["enter to select"], any: NAV_HINTS }],
  },
  {
    id: "mcp_elicitation_prompt",
    state: "blocked",
    priority: 980,
    region: "whole",
    contains: ["esc to cancel"],
    line: [/^\s*MCP server ["“].+["”] requests your input\s*$/i],
  },
  {
    id: "live_turn_working",
    state: "working",
    priority: 970,
    region: "bottom:12",
    any: [
      { line: [/^\s*[⏸⏵].*esc to interrupt(?:\s|·|$)/u] },
      { line: [/^\s*[*·✢✳✶✻✽]\s+\S.*…(?:\s+\(\d+[smh](?:\s|·)|\s*$)/u] },
      { line: [/^\s*[*·✢✶✻✽]\s+Waiting for [1-9]\d* background agents? to finish\s*$/u] },
    ],
  },
  {
    id: "live_prompt_box",
    state: "idle",
    priority: 950,
    region: "prompt_box",
    line: [/^\s*❯/u],
    not: [{ contains: ["enter to select"] }, { contains: ["esc to cancel"] }, ...NAV_HINTS],
  },
  {
    id: "permission_prompt",
    state: "blocked",
    priority: 850,
    region: "whole",
    contains: ["do you want to proceed?"],
    line: [/^\s*❯?\s*1\.\s*yes\b/i],
  },
  {
    id: "legacy_blocker",
    state: "blocked",
    priority: 300,
    region: "whole",
    any: [
      { contains: ["do you want to"], any: [{ contains: ["yes"] }, { contains: ["❯"] }] },
      { contains: ["waiting for permission"] },
      { contains: ["do you want to allow this connection?"] },
      { contains: ["i am using this for local development"] },
    ],
    not: [{ regex: [/^\s*❯\s*$/mu] }],
  },
  {
    id: "osc_title_idle",
    state: "idle",
    priority: 250,
    region: "title",
    regex: [/^✳ /u],
  },
];

const CODEX_SPINNER = /(?:^| )[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏](?: |$)/u;

export const CODEX_RULES: Rule[] = [
  { id: "osc_title_blocked", state: "blocked", priority: 1100, region: "title", contains: ["Action Required"] },
  { id: "osc_title_working", state: "working", priority: 1050, region: "title", regex: [CODEX_SPINNER] },
  {
    id: "trust_directory",
    state: "blocked",
    priority: 950,
    region: "top:20",
    any: [
      { regex: [/Do\s+you\s+trust\s+the\s+contents\s+of\s+this\s+directory\?/] },
      { contains: ["Trust this folder?"] },
    ],
  },
  {
    id: "startup_update",
    state: "blocked",
    priority: 950,
    region: "bottom:20",
    any: [{ contains: ["Update available!", "Update now"] }, { regex: [/enter\s+continue\s+·\s+esc\s+skip\s*$/] }],
  },
  {
    id: "live_strong_blocker",
    state: "blocked",
    priority: 900,
    region: "bottom:20",
    any: [
      { contains: ["press enter to confirm or esc to cancel"] },
      { contains: ["enter to submit answer"] },
      { contains: ["enter to submit all"] },
      { contains: ["allow command?"] },
      { contains: ["would you like to run the following command?"] },
      { contains: ["yes, proceed"] },
    ],
  },
  {
    id: "screen_working",
    state: "working",
    priority: 500,
    region: "bottom:15",
    any: [{ line: [/\((?:\d+[hm] )*\d+s • [^)]*to interrupt\)/u] }, { line: [/esc to interrupt\)/] }],
  },
  {
    id: "osc_title_idle",
    state: "idle",
    priority: 100,
    region: "title",
    regex: [/\S/],
    not: [{ regex: [CODEX_SPINNER] }, { contains: ["Action Required"] }],
  },
  {
    id: "prompt_visible_idle",
    state: "idle",
    priority: 90,
    region: "bottom:8",
    line: [/^\s*›/u],
  },
];

export const ANTIGRAVITY_RULES: Rule[] = [
  { id: "permission_prompt", state: "blocked", priority: 300, region: "bottom:2", contains: ["navigate", "tab amend"] },
  { id: "question_prompt", state: "blocked", priority: 290, region: "bottom:2", contains: ["navigate", "esc skip"] },
  {
    id: "trust_prompt",
    state: "blocked",
    priority: 280,
    region: "bottom:8",
    contains: ["do you trust the contents of this project?", "enter confirm"],
  },
  {
    id: "legacy_permission_prompt",
    state: "blocked",
    priority: 270,
    region: "whole",
    contains: ["requesting permission for:"],
  },
  {
    id: "esc_cancel_footer_working",
    state: "working",
    priority: 110,
    region: "bottom:2",
    regex: [/^\s*─{3,}\s*esc to cancel\b/mu],
  },
  { id: "spinner_working", state: "working", priority: 100, region: "bottom:12", line: [/^\s*[⠁-⣿]+\s+\S/u] },
  { id: "shortcuts_footer_idle", state: "idle", priority: 50, region: "bottom:3", contains: ["? for shortcuts"] },
];

export function rulesFor(h: Harness): Rule[] {
  switch (h) {
    case "claude-code":
      return CLAUDE_RULES;
    case "codex":
      return CODEX_RULES;
    case "antigravity":
      return ANTIGRAVITY_RULES;
    default:
      return [];
  }
}

// ---------- prompt emptiness (used before typing a nudge) ----------

const NBSP = / /g;

/** Strip ANSI escapes, keeping track of whether non-space chars are dim (placeholder text). */
function visibleNonDim(line: string): string {
  let dim = false;
  let out = "";
  const re = /\x1b\[([0-9;]*)m|\x1b\][^\x07]*\x07|\x1b[^\[\]]|([^\x1b])/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line))) {
    if (m[1] !== undefined) {
      const codes = m[1] === "" ? [0] : m[1].split(";").map(Number);
      for (const c of codes) {
        if (c === 0 || c === 22) dim = false;
        else if (c === 2) dim = true;
      }
    } else if (m[2] !== undefined) {
      if (!dim) out += m[2];
    }
  }
  return out;
}

export function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b[^\[\]]/g, "");
}

/**
 * Is the agent's input line empty? `ansi` is the screen captured with
 * escape sequences (tmux capture-pane -e), so placeholder text rendered
 * dim can be told apart from text the user typed. Returns null when the
 * prompt cannot be located (treat as "not safe").
 */
export function promptIsEmpty(h: Harness, ansi: string): boolean | null {
  const plain = stripAnsi(ansi);
  if (h === "claude-code") {
    const box = regionText({ text: plain, title: "" }, "prompt_box");
    if (!box) return null;
    const lines = box.split("\n").filter((l) => l.trim().length);
    if (!lines.length) return null;
    const first = lines[0]!;
    if (!/^\s*❯/u.test(first)) return null;
    // Claude shows dim placeholder suggestions too: check non-dim text after the marker
    const ansiLines = ansi.split("\n");
    const raw = ansiLines.find((l) => stripAnsi(l) === first) ?? first;
    const rest = visibleNonDim(raw).replace(NBSP, " ").replace(/^\s*❯/u, "").trim();
    return rest.length === 0 && lines.length === 1;
  }
  if (h === "codex") {
    const ansiLines = ansi.split("\n");
    for (let i = ansiLines.length - 1; i >= 0; i--) {
      const p = stripAnsi(ansiLines[i]!);
      if (/^\s*›/u.test(p)) {
        const rest = visibleNonDim(ansiLines[i]!).replace(NBSP, " ").replace(/^\s*›/u, "").trim();
        return rest.length === 0;
      }
    }
    return null;
  }
  if (h === "antigravity") {
    // prompt box "> " style; fall back to "not found"
    const lines = plain.split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const l = lines[i]!;
      const m = /^\s*[│|]?\s*[>❯›]\s?(.*?)[│|]?\s*$/u.exec(l);
      if (m) return m[1]!.replace(NBSP, " ").trim().length === 0;
    }
    return null;
  }
  return null;
}

export function detectFor(h: Harness, screen: Screen): Detection {
  return detect(rulesFor(h), screen);
}

const DEFAULT_TITLES = new Set(["claude code", "claude", "codex", "antigravity", ""]);

/**
 * The session's own name as the harness shows it in the terminal title
 * (Claude Code: "✳ <session name>", or a spinner while working). Null when
 * the title is a harness default or a shell's, so views fall back to the ABX
 * name.
 */
export function sessionTitle(raw: string | null | undefined): string | null {
  let t = String(raw ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/^[^\p{L}\p{N}]+/u, "")
    .trim();
  if (!t || DEFAULT_TITLES.has(t.toLowerCase())) return null;
  if (/^[\w.-]+@[\w.-]+[: ]/.test(t)) return null; // shell prompt: user@host:dir
  if (/action required/i.test(t)) return null;
  if (t.length > 80) t = t.slice(0, 79) + "…";
  return t;
}

/** A native (Claude Code SendMessage) recipient: "name [abc123]" → "name". */
export function nativeName(to: string): string {
  return to.replace(/\s*\[[0-9a-f]{4,}\]\s*$/i, "").trim();
}
