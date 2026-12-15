/**
 * Bring a session to the front: select its tmux pane, then raise the terminal
 * window that shows its tmux session (X11: wmctrl or xdotool).
 *
 * The window is found from the tmux client attached to the session: the
 * client's ancestors are walked for a WINDOWID (kitty, xterm, alacritty, ...),
 * else for the X windows owned by an ancestor process; a terminal that owns
 * many windows (gnome-terminal) is narrowed by the window title, which tmux
 * sets to the session name when `set-titles` is on.
 *
 * ABX_FOCUS_CMD overrides the window step (Wayland, macOS, other setups). It
 * runs with `sh -c` and gets ABX_TMUX_SESSION, ABX_PANE, ABX_CLIENT_PID and
 * ABX_CLIENT_TTY in its environment (values are never spliced into the command).
 */
import { readFileSync } from "node:fs";
import { paneInfo, selectPane, sessionClients, type PaneRef } from "./tmux.ts";
import { api } from "./client.ts";
import type { Paths } from "./paths.ts";

export interface FocusResult {
  ok: boolean;
  /** One line for the user. */
  note: string;
  tmux_session?: string;
  window?: string;
}

function sh(argv: string[], env?: Record<string, string>): { ok: boolean; out: string } {
  try {
    const p = Bun.spawnSync(argv, { stdout: "pipe", stderr: "pipe", env: { ...process.env, ...env }, timeout: 3000 });
    return { ok: p.exitCode === 0, out: p.stdout.toString() };
  } catch {
    return { ok: false, out: "" };
  }
}
const have = (cmd: string) => sh(["sh", "-c", `command -v ${cmd}`]).ok;

function parentPid(pid: number): number {
  try {
    // /proc/<pid>/stat: "pid (comm) state ppid ..."; comm may contain spaces or parens
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]) || 0;
  } catch {
    return 0;
  }
}

function windowIdOf(pid: number): string | null {
  try {
    const env = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0");
    const v = env.find((e) => e.startsWith("WINDOWID="))?.slice(9);
    return v && /^\d+$/.test(v) ? "0x" + Number(v).toString(16).padStart(8, "0") : null;
  } catch {
    return null;
  }
}

/** Does a window title name this tmux session (as a whole word)? */
export function titleNames(title: string, session: string): boolean {
  const i = title.indexOf(session);
  if (i < 0) return false;
  const before = title[i - 1], after = title[i + session.length];
  const edge = (c: string | undefined) => c === undefined || /[\s:\[\]()|❐"'<>,]/.test(c);
  return edge(before) && edge(after);
}

/** X windows as (id, pid, title), from wmctrl. */
function xWindows(): { id: string; pid: number; title: string }[] {
  if (!have("wmctrl")) return [];
  const r = sh(["wmctrl", "-lp"]);
  if (!r.ok) return [];
  return r.out
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const m = /^(0x[0-9a-f]+)\s+-?\d+\s+(\d+)\s+\S+\s?(.*)$/i.exec(l);
      return m ? { id: m[1]!.toLowerCase(), pid: Number(m[2]), title: m[3] ?? "" } : null;
    })
    .filter((w): w is { id: string; pid: number; title: string } => !!w);
}

/** The X window of the terminal that runs a tmux client, or null. */
export function findWindow(clientPid: number, session: string): string | null {
  const chain: number[] = [];
  for (let p = clientPid, i = 0; p > 1 && i < 12; p = parentPid(p), i++) chain.push(p);
  for (const p of chain) {
    const id = windowIdOf(p);
    if (id) return id;
  }
  const wins = xWindows();
  for (const p of chain) {
    const mine = wins.filter((w) => w.pid === p);
    if (mine.length === 1) return mine[0]!.id;
    if (mine.length > 1) {
      const named = mine.filter((w) => titleNames(w.title, session));
      if (named.length >= 1) return named[0]!.id;
    }
  }
  const named = wins.filter((w) => titleNames(w.title, session));
  return named.length === 1 ? named[0]!.id : null;
}

function activate(id: string): boolean {
  if (have("wmctrl") && sh(["wmctrl", "-i", "-a", id]).ok) return true;
  return have("xdotool") && sh(["xdotool", "windowactivate", String(Number(id))]).ok;
}

export function focusPane(ref: PaneRef): FocusResult {
  const info = paneInfo(ref);
  if (!info) return { ok: false, note: `pane ${ref.pane} no longer exists` };
  selectPane(ref);
  const session = info.session;
  const clients = sessionClients(ref.socket, session);
  if (!clients.length) {
    return { ok: false, tmux_session: session, note: `selected the pane, but no terminal shows tmux session "${session}"; attach with: tmux attach -t '${session}'` };
  }
  const c = clients[0]!;
  const custom = process.env.ABX_FOCUS_CMD;
  if (custom) {
    const r = sh(["sh", "-c", custom], { ABX_TMUX_SESSION: session, ABX_PANE: ref.pane, ABX_CLIENT_PID: String(c.pid), ABX_CLIENT_TTY: c.tty });
    return { ok: r.ok, tmux_session: session, note: r.ok ? `raised tmux session "${session}" (ABX_FOCUS_CMD)` : "ABX_FOCUS_CMD failed" };
  }
  if (!process.env.DISPLAY) {
    return { ok: false, tmux_session: session, note: `selected the pane in tmux session "${session}"; raising a window needs X11 (DISPLAY) or ABX_FOCUS_CMD` };
  }
  const win = findWindow(c.pid, session);
  if (!win) return { ok: false, tmux_session: session, note: `selected the pane; found no window for tmux session "${session}" (install wmctrl, or turn on tmux set-titles)` };
  const ok = activate(win);
  return { ok, tmux_session: session, window: win, note: ok ? `raised the window of tmux session "${session}"` : `found window ${win} but could not raise it` };
}

/** Raise a session by address (or a unique session name): `abx raise` and the web monitor. */
export async function raiseSession(p: Paths, addr: string): Promise<FocusResult & { addr?: string }> {
  const v = await api<{ sessions: { addr: string; name: string; pane?: string | null; tmux?: string | null }[] }>(p, "/graph");
  const exact = v.sessions.find((s) => s.addr === addr);
  const byName = v.sessions.filter((s) => s.name === addr || s.addr.endsWith("/" + addr));
  const s = exact ?? (byName.length === 1 ? byName[0] : undefined);
  if (!s) return { ok: false, note: byName.length > 1 ? `"${addr}" is ambiguous: ${byName.map((x) => x.addr).join(", ")}` : `no live session "${addr}"` };
  if (!s.pane) return { ok: false, addr: s.addr, note: `${s.addr} has no tmux pane` };
  return { ...focusPane({ pane: s.pane, socket: s.tmux ?? null }), addr: s.addr };
}
