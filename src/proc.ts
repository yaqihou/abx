import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { basename } from "node:path";
import { HARNESSES, type Harness } from "./types.ts";

export interface ProcInfo {
  pid: number;
  ppid: number;
  argv: string[];
}

export function proc(pid: number): ProcInfo | null {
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

/**
 * Codex's shared app-server ("codex app-server ... --managed-daemon") hosts the threads of every Codex
 * window: MCP servers and the notify program run under it, not under the window's own `codex` process.
 * Its environment is the one of the terminal that first started it, so it says nothing about which
 * window a thread belongs to.
 */
export function isSharedHost(p: ProcInfo): boolean {
  return harnessFromArgv(p.argv) === "codex" && p.argv.includes("app-server");
}

/** Process start time in clock ticks since boot (comparable between processes); null when unreadable. */
export function startTicks(pid: number): number | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const v = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
    return Number.isFinite(v) ? v : null;
  } catch {
    return null;
  }
}

function procCwd(pid: number): string | null {
  try {
    return readlinkSync(`/proc/${pid}/cwd`);
  } catch {
    return null;
  }
}

export interface CodexClient {
  pid: number;
  start: number;
  cwd: string;
  env: Record<string, string>;
}

/** Codex windows (the `codex` TUI, not its app-server or helpers) running in a tmux pane. */
export function codexClients(): CodexClient[] {
  const out: CodexClient[] = [];
  let pids: number[] = [];
  try {
    pids = readdirSync("/proc").filter((d) => /^\d+$/.test(d)).map(Number);
  } catch {
    return out;
  }
  const isClient = (p: ProcInfo | null) => {
    if (!p || harnessFromArgv(p.argv) !== "codex" || isSharedHost(p)) return false;
    const b = basename(p.argv[0] ?? "").toLowerCase();
    return !b.startsWith("codex-") || p.argv.some((a) => a.includes("@openai/codex"));
  };
  for (const pid of pids) {
    if (pid === process.pid) continue;
    const p = proc(pid);
    if (!isClient(p)) continue;
    if (isClient(proc(p!.ppid))) continue; // the npm wrapper's native child: count the window once
    const env = procEnv(pid);
    const cwd = procCwd(pid);
    const start = startTicks(pid);
    if (!env.TMUX_PANE || !cwd || start == null) continue;
    out.push({ pid, start, cwd, env });
  }
  return out;
}

/**
 * The Codex window a thread of the shared app-server belongs to: a window in the thread's folder,
 * the latest one started before `notAfter` (the MCP server starts a few seconds after its window).
 * Null when no window matches, or when the choice is ambiguous and `unique` is asked for.
 */
export function pickCodexClient(
  clients: CodexClient[],
  cwd: string,
  notAfter: number | null,
  unique = false,
): CodexClient | null {
  const here = clients.filter((c) => c.cwd === cwd);
  if (unique) return here.length === 1 ? here[0]! : null;
  const before = notAfter == null ? here : here.filter((c) => c.start <= notAfter);
  const pool = before.length ? before : here;
  return pool.sort((a, b) => b.start - a.start)[0] ?? null;
}
