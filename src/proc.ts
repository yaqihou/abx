import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { HARNESSES, type Harness } from "./types.ts";

export interface ProcInfo {
  pid: number;
  ppid: number;
  argv: string[];
}

function proc(pid: number): ProcInfo | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    const argv = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
    return { pid, ppid, argv };
  } catch {
    return null;
  }
}

/** Parent process chain (nearest first), up to `depth` levels. */
export function ancestors(depth = 8, start = process.ppid): ProcInfo[] {
  const out: ProcInfo[] = [];
  let pid = start;
  for (let i = 0; i < depth && pid > 1; i++) {
    const p = proc(pid);
    if (!p) break;
    out.push(p);
    pid = p.ppid;
  }
  return out;
}

export function harnessFromArgv(argv: string[]): Harness | null {
  for (const a of argv.slice(0, 3)) {
    const b = basename(a).toLowerCase();
    if (b === "claude" || b.startsWith("claude-code") || a.includes("@anthropic-ai/claude-code")) return "claude-code";
    if (b === "codex" || a.includes("@openai/codex") || b.startsWith("codex-")) return "codex";
    if (b === "agy" || b.startsWith("antigravity")) return "antigravity";
  }
  return null;
}

export function detectHarness(env = process.env, chain = ancestors()): { harness: Harness; agent: ProcInfo | null } {
  const forced = env.ABX_HARNESS as Harness | undefined;
  for (const p of chain) {
    const h = harnessFromArgv(p.argv);
    if (h) return { harness: forced && HARNESSES.includes(forced) ? forced : h, agent: p };
  }
  return { harness: forced && HARNESSES.includes(forced) ? forced : "generic", agent: null };
}

/** Did this Claude Code process load us as a channel? */
export function channelFlagPresent(argv: string[], serverName: string): boolean {
  const flags = ["--dangerously-load-development-channels", "--channels"];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const entries: string[] = [];
    const eq = flags.find((f) => a.startsWith(f + "="));
    if (eq) entries.push(a.slice(eq.length + 1));
    else if (flags.includes(a)) {
      // the flag takes one or more entries, until the next option
      for (let j = i + 1; j < argv.length && !argv[j]!.startsWith("-"); j++) entries.push(argv[j]!);
    } else continue;
    if (entries.join(" ").split(/[\s,]+/).includes(`server:${serverName}`)) return true;
  }
  return false;
}


/** Environment of another process of ours (Linux /proc). Empty when unreadable. */
export function procEnv(pid: number): Record<string, string> {
  try {
    const raw = readFileSync(`/proc/${pid}/environ`, "utf8");
    const env: Record<string, string> = {};
    for (const kv of raw.split("\0")) {
      const i = kv.indexOf("=");
      if (i > 0) env[kv.slice(0, i)] = kv.slice(i + 1);
    }
    return env;
  } catch {
    return {};
  }
}

/** Keys the shim inherits from the agent process when the harness strips them from MCP servers. */
export const INHERITED_KEYS = ["TMUX", "TMUX_PANE", "ABX_NAME", "ABX_PROJECT", "ABX_INSTANCE", "ABX_HOME", "ABX_PUSH"];
