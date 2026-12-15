/**
 * Bring a session to the front: select its tmux pane, then focus the terminal
 * window that shows its tmux session and move the mouse onto it (awesome
 * through awesome-client, other X11 window managers through wmctrl/xdotool;
 * ABX_RAISE_POINTER=0 or `abx raise --no-pointer` leaves the mouse alone).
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

/** Lua for awesome: switch to the client's tag, focus and raise it, optionally move the pointer onto it. */
export function awesomeLua(id: string, pointer: boolean): string {
  const win = Number(id); // a number, never text from outside
  if (!Number.isSafeInteger(win)) throw new Error(`bad window id ${id}`);
  return [
    `for _, c in ipairs(client.get()) do`,
    `  if c.window == ${win} then`,
    `    c.minimized = false`,
    `    c:jump_to(false)`,
    pointer ? `    local g = c:geometry(); mouse.coords({ x = g.x + math.floor(g.width / 2), y = g.y + math.floor(g.height / 2) }, true)` : "",
    `    return "abx-ok"`,
    `  end`,
    `end`,
    `return "abx-none"`,
  ].filter(Boolean).join("\n");
}

function awesomeRunning(): boolean {
  return (process.env.XDG_CURRENT_DESKTOP ?? "").toLowerCase().includes("awesome") || sh(["pgrep", "-x", "awesome"]).ok;
}

/**
 * Bring a window to the front and give it the keyboard focus, on the window
 * manager we find: awesome (its tag is switched to), else any EWMH window
 * manager through wmctrl/xdotool. With pointer, the mouse moves to the
 * window's centre, so focus-follows-mouse setups keep the focus there.
 */
export function activateWindow(id: string, pointer: boolean): { ok: boolean; via: string } {
  if (awesomeRunning() && have("awesome-client")) {
    const r = Bun.spawnSync(["awesome-client"], { stdin: new TextEncoder().encode(awesomeLua(id, pointer)), stdout: "pipe", stderr: "pipe", timeout: 3000 });
    if (r.exitCode === 0 && r.stdout.toString().includes("abx-ok")) return { ok: true, via: "awesome" };
  }
  let ok = false, via = "";
  if (have("wmctrl") && sh(["wmctrl", "-i", "-a", id]).ok) { ok = true; via = "wmctrl"; }
  if (have("xdotool")) {
    const dec = String(Number(id));
    if (!ok && sh(["xdotool", "windowactivate", "--sync", dec]).ok) { ok = true; via = "xdotool"; }
    if (ok) sh(["xdotool", "windowfocus", dec]);
    if (ok && pointer) {
      const g = Object.fromEntries(sh(["xdotool", "getwindowgeometry", "--shell", dec]).out.split("\n").filter((l) => l.includes("=")).map((l) => l.split("=") as [string, string]));
      const x = Number(g.X) + Math.floor(Number(g.WIDTH) / 2), y = Number(g.Y) + Math.floor(Number(g.HEIGHT) / 2);
      if (Number.isFinite(x) && Number.isFinite(y)) sh(["xdotool", "mousemove", String(x), String(y)]);
    }
  }
  return { ok, via };
}

export function focusPane(ref: PaneRef, opts: { pointer?: boolean } = {}): FocusResult {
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
  const pointer = opts.pointer ?? process.env.ABX_RAISE_POINTER !== "0";
  const { ok, via } = activateWindow(win, pointer);
  return { ok, tmux_session: session, window: win, note: ok ? `focused the window of tmux session "${session}" (${via}${pointer ? ", pointer moved" : ""})` : `found window ${win} but could not raise it` };
}

/** Raise a session by address (or a unique session name): `abx raise` and the web monitor. */
export async function raiseSession(p: Paths, addr: string, opts: { pointer?: boolean } = {}): Promise<FocusResult & { addr?: string }> {
  const v = await api<{ sessions: { addr: string; name: string; pane?: string | null; tmux?: string | null }[] }>(p, "/graph");
  const exact = v.sessions.find((s) => s.addr === addr);
  const byName = v.sessions.filter((s) => s.name === addr || s.addr.endsWith("/" + addr));
  const s = exact ?? (byName.length === 1 ? byName[0] : undefined);
  if (!s) return { ok: false, note: byName.length > 1 ? `"${addr}" is ambiguous: ${byName.map((x) => x.addr).join(", ")}` : `no live session "${addr}"` };
  if (!s.pane) return { ok: false, addr: s.addr, note: `${s.addr} has no tmux pane` };
  return { ...focusPane({ pane: s.pane, socket: s.tmux ?? null }, opts), addr: s.addr };
}
