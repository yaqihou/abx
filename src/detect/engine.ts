/**
 * Screen-based agent state detection.
 *
 * The rule model follows herdr's detection manifests
 * (https://github.com/herdrdev/herdr, Apache-2.0): each rule matches
 * substrings / regexes against a region of the visible terminal screen or
 * the terminal title, and the highest-priority matching rule decides the
 * state. This is a small re-implementation for tmux panes, not a port of
 * herdr's engine.
 *
 * Modified from herdr (Apache-2.0) by Yaqi Hou, 2026: the rule model is
 * herdr's; this engine is new code. See NOTICE.
 */

export type DetectedState = "working" | "idle" | "blocked" | "unknown";

export type Region =
  | "title" // terminal (OSC) title set by the agent
  | "whole" // whole visible screen
  | `bottom:${number}` // last N non-empty lines
  | `top:${number}` // first N non-empty lines
  | "after_rule" // text after the last horizontal rule line
  | "prompt_box"; // text between the last two horizontal rule lines

export interface Cond {
  /** All substrings must be present (case-insensitive). */
  contains?: string[];
  /** All regexes must match the region text. */
  regex?: RegExp[];
  /** Each regex must match at least one line. */
  line?: RegExp[];
  /** At least one sub-condition must hold. */
  any?: Cond[];
  /** All sub-conditions must hold. */
  all?: Cond[];
  /** No sub-condition may hold. */
  not?: Cond[];
}

export interface Rule extends Cond {
  id: string;
  state: DetectedState;
  priority: number;
  region: Region;
}

export interface Screen {
  text: string; // plain visible screen (tmux capture-pane -p)
  title: string; // pane title
}

const RULE_LINE = /^\s*[─━]{3,}/;

function nonEmptyLines(text: string): string[] {
  return text.split("\n").filter((l) => l.trim().length > 0);
}

export function regionText(screen: Screen, region: Region): string {
  if (region === "title") return screen.title;
  const text = screen.text.replace(/\s+$/, "");
  if (region === "whole") return text;
  if (region.startsWith("bottom:")) {
    const n = Number(region.slice(7));
    return nonEmptyLines(text).slice(-n).join("\n");
  }
  if (region.startsWith("top:")) {
    const n = Number(region.slice(4));
    return nonEmptyLines(text).slice(0, n).join("\n");
  }
  const lines = text.split("\n");
  const ruleIdx: number[] = [];
  lines.forEach((l, i) => RULE_LINE.test(l) && ruleIdx.push(i));
  if (region === "after_rule") {
    const last = ruleIdx.at(-1);
    return last === undefined ? "" : lines.slice(last + 1).join("\n");
  }
  if (region === "prompt_box") {
    if (ruleIdx.length < 2) return "";
    const a = ruleIdx.at(-2)!;
    const b = ruleIdx.at(-1)!;
    return lines.slice(a + 1, b).join("\n");
  }
  return text;
}

export function condMatches(c: Cond, text: string): boolean {
  if (c.contains) {
    const lower = text.toLowerCase();
    for (const s of c.contains) if (!lower.includes(s.toLowerCase())) return false;
  }
  if (c.regex) {
    for (const r of c.regex) {
      r.lastIndex = 0;
      if (!r.test(text)) return false;
    }
  }
  if (c.line) {
    const lines = text.split("\n");
    for (const r of c.line) {
      if (!lines.some((l) => (r.lastIndex = 0, r.test(l)))) return false;
    }
  }
  if (c.all && !c.all.every((s) => condMatches(s, text))) return false;
  if (c.any && !c.any.some((s) => condMatches(s, text))) return false;
  if (c.not && c.not.some((s) => condMatches(s, text))) return false;
  return true;
}

export interface Detection {
  state: DetectedState;
  rule: string | null;
}

export function detect(rules: Rule[], screen: Screen): Detection {
  const sorted = [...rules].sort((a, b) => b.priority - a.priority);
  for (const r of sorted) {
    if (condMatches(r, regionText(screen, r.region))) return { state: r.state, rule: r.id };
  }
  return { state: "unknown", rule: null };
}
