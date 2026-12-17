/** Thin wrappers around the tmux CLI. Every call targets an explicit server socket when known. */

export interface PaneRef {
  pane: string; // %id
  socket: string | null; // tmux server socket path (from $TMUX), null = default server
}

function run(socket: string | null, args: string[]): { ok: boolean; out: string; err: string } {
  const argv = socket ? ["tmux", "-S", socket, ...args] : ["tmux", ...args];
  try {
    const p = Bun.spawnSync(argv, { stdout: "pipe", stderr: "pipe", env: { ...process.env, TMUX: "" } });
    return { ok: p.exitCode === 0, out: p.stdout.toString(), err: p.stderr.toString() };
  } catch (e: any) {
    return { ok: false, out: "", err: String(e?.message ?? e) };
  }
}

/** Pane + socket of the current process, from the environment. */
export function currentPane(env: Record<string, string | undefined> = process.env): PaneRef | null {
  const pane = env.TMUX_PANE;
  if (!pane) return null;
  const socket = env.TMUX ? env.TMUX.split(",")[0] || null : null;
  return { pane, socket };
}

export function paneExists(ref: PaneRef): boolean {
  const r = run(ref.socket, ["display-message", "-p", "-t", ref.pane, "#{pane_id}"]);
  return r.ok && r.out.trim() === ref.pane;
}

export function paneInfo(ref: PaneRef): { title: string; window: string; session: string; command: string; owner: string } | null {
  const sep = "<<abx>>"; // control characters are escaped by tmux
  const r = run(ref.socket, [
    "display-message",
    "-p",
    "-t",
    ref.pane,
    ["#{pane_id}", "#{pane_title}", "#{window_name}", "#{session_name}", "#{pane_current_command}", `#{${OWNER_OPTION}}`, `#{${OWNER_PANE_OPTION}}`].join(sep),
  ]);
  if (!r.ok) return null;
  const [id = "", title = "", window = "", session = "", command = "", owner = "", ownerPane = ""] = r.out.replace(/\n$/, "").split(sep);
  // tmux exits 0 with empty fields for a pane that does not exist
  if (id !== ref.pane) return null;
  // user options are inherited (pane < window < session), so an owner counts
  // only on the very pane abx spawn started: a pane split off later is not a helper
  return { title, window, session, command, owner: ownerPane === id ? owner : "" };
}

/** Where a pane sits: its tmux session and window, and its rectangle inside the window (in cells). */
export interface PanePlace {
  session: string;
  window: string; // window name
  window_index: number;
  pane_index: number;
  left: number;
  top: number;
  width: number;
  height: number;
}

/** Every pane of a tmux server with its place, by pane id. */
export function listPanes(socket: string | null): Map<string, PanePlace> {
  const sep = "<<abx>>";
  const f = ["pane_id", "session_name", "window_name", "window_index", "pane_index", "pane_left", "pane_top", "pane_width", "pane_height"];
  const r = run(socket, ["list-panes", "-a", "-F", f.map((x) => `#{${x}}`).join(sep)]);
  const out = new Map<string, PanePlace>();
  if (!r.ok) return out;
  for (const line of r.out.split("\n")) {
    const [id, session = "", window = "", wi, pi, l, t, w, h] = line.split(sep);
    if (!id || h === undefined) continue;
    // a window linked into two sessions lists its panes twice: keep the first
    if (!out.has(id)) out.set(id, { session, window, window_index: Number(wi), pane_index: Number(pi), left: Number(l), top: Number(t), width: Number(w), height: Number(h) });
  }
  return out;
}

/**
 * Where pane `b` is as seen from pane `a` of the same server, in words a
 * person would use ("next to you, on your right"). Directions exist only
 * inside one tmux window; beyond it the window or tmux session is named.
 */
export function relativePlace(a: PanePlace, b: PanePlace): string {
  if (a.session !== b.session) return `tmux session "${b.session}", window ${b.window_index}${b.window ? ` "${b.window}"` : ""}`;
  if (a.window_index !== b.window_index) {
    const d = b.window_index - a.window_index;
    return `${d === 1 ? "next window" : d === -1 ? "previous window" : "another window"} of your tmux session (window ${b.window_index}${b.window ? ` "${b.window}"` : ""})`;
  }
  const overlap = (a0: number, an: number, b0: number, bn: number) => Math.min(a0 + an, b0 + bn) - Math.max(a0, b0) > 0;
  const rows = overlap(a.top, a.height, b.top, b.height), cols = overlap(a.left, a.width, b.left, b.width);
  const right = b.left >= a.left + a.width, left = b.left + b.width <= a.left, below = b.top >= a.top + a.height, above = b.top + b.height <= a.top;
  // panes that touch are one separator cell apart
  const touch = (gap: number) => gap <= 1;
  let dir: string, near = false;
  if (rows && (right || left)) {
    dir = right ? "on your right" : "on your left";
    near = touch(right ? b.left - (a.left + a.width) : a.left - (b.left + b.width));
  } else if (cols && (below || above)) {
    dir = below ? "below you" : "above you";
    near = touch(below ? b.top - (a.top + a.height) : a.top - (b.top + b.height));
  } else if (right || left || below || above) {
    dir = `${above ? "above" : below ? "below" : "level with"} you, to the ${right ? "right" : "left"}`;
  } else return "same tmux window";
  return `${near ? "next to you, " : ""}${dir} (same tmux window)`;
}

/** Pane options set by abx spawn: who started a helper, and the helper's own pane id. */
export const OWNER_OPTION = "@abx_owner";
export const OWNER_PANE_OPTION = "@abx_owner_pane";

/** Close a pane (and its window when it was the only pane). */
export function killPane(ref: PaneRef): boolean {
  return run(ref.socket, ["kill-pane", "-t", ref.pane]).ok;
}

export function capture(ref: PaneRef, ansi = false): string | null {
  const args = ["capture-pane", "-p", "-t", ref.pane];
  if (ansi) args.splice(1, 0, "-e");
  const r = run(ref.socket, args);
  return r.ok ? r.out : null;
}

/** Type literal text into a pane, then press Enter after a short pause (so TUIs don't treat it as a paste+newline). */
export async function typeLine(ref: PaneRef, text: string, enterDelayMs = 250): Promise<boolean> {
  const safe = text.replace(/[\r\n]+/g, " ");
  const a = run(ref.socket, ["send-keys", "-t", ref.pane, "-l", safe]);
  if (!a.ok) return false;
  await Bun.sleep(enterDelayMs);
  const b = run(ref.socket, ["send-keys", "-t", ref.pane, "Enter"]);
  return b.ok;
}

export function sendKeys(ref: PaneRef, ...keys: string[]): boolean {
  return run(ref.socket, ["send-keys", "-t", ref.pane, ...keys]).ok;
}

/** Show a status-line message on every client attached to the server. */
export function displayToClients(socket: string | null, text: string): void {
  const r = run(socket, ["list-clients", "-F", "#{client_name}"]);
  if (!r.ok) return;
  for (const client of r.out.split("\n").filter(Boolean)) {
    run(socket, ["display-message", "-c", client, "-d", "6000", text]);
  }
}

export function hasTmux(): boolean {
  try {
    return Bun.spawnSync(["tmux", "-V"], { stdout: "pipe", stderr: "pipe" }).exitCode === 0;
  } catch {
    return false;
  }
}

/** Make a pane the active pane of its window and that window the current one of its session. */
export function selectPane(ref: PaneRef): boolean {
  const w = run(ref.socket, ["select-window", "-t", ref.pane]);
  const p = run(ref.socket, ["select-pane", "-t", ref.pane]);
  return w.ok && p.ok;
}

/** Clients attached to a tmux session, most recently active first. */
export function sessionClients(socket: string | null, session: string): { pid: number; tty: string; activity: number }[] {
  const sep = "<<abx>>";
  const r = run(socket, ["list-clients", "-F", ["#{client_pid}", "#{client_tty}", "#{session_name}", "#{client_activity}"].join(sep)]);
  if (!r.ok) return [];
  return r.out
    .split("\n")
    .filter(Boolean)
    .map((l) => l.split(sep))
    .filter((f) => f[2] === session)
    .map((f) => ({ pid: Number(f[0]), tty: f[1] ?? "", activity: Number(f[3]) || 0 }))
    .sort((a, b) => b.activity - a.activity);
}

/** The pane the most recently active client of a tmux server shows, and when that client last had input (ms). */
export function activeClientPane(socket: string | null): { pane: string; activity: number } | null {
  const sep = "<<abx>>";
  const r = run(socket, ["list-clients", "-F", ["#{client_activity}", "#{pane_id}"].join(sep)]);
  if (!r.ok) return null;
  let best: { pane: string; activity: number } | null = null;
  for (const l of r.out.split("\n")) {
    const [a, pane] = l.split(sep);
    const activity = (Number(a) || 0) * 1000;
    if (pane && (!best || activity > best.activity)) best = { pane, activity };
  }
  return best;
}

/** The sessions of a tmux server, with the folder each was started in. */
export function listSessions(socket: string | null): { name: string; path: string; windows: number }[] {
  const sep = "<<abx>>";
  const r = run(socket, ["list-sessions", "-F", ["#{session_name}", "#{session_path}", "#{session_windows}"].join(sep)]);
  if (!r.ok) return [];
  return r.out
    .split("\n")
    .filter(Boolean)
    .map((l) => l.split(sep))
    .map(([name = "", path = "", w = "0"]) => ({ name, path, windows: Number(w) || 0 }));
}

/** tmux's own spelling of a session name: "." and ":" become "_" (my.site -> my_site). */
export function tmuxSessionName(s: string): string {
  return s.replace(/[.:]/g, "_");
}

/** Start a detached tmux session in `dir`. */
export function newSession(socket: string | null, name: string, dir: string): { ok: boolean; err: string } {
  const r = run(socket, ["new-session", "-d", "-s", name, "-c", dir]);
  return { ok: r.ok, err: r.err.trim() };
}

/** Open a window running `command` (a shell command line) in a session; returns its pane id. */
export function newWindow(socket: string | null, session: string, name: string, dir: string, command: string): { pane: string | null; err: string } {
  // "=name:" matches that session exactly, never by prefix
  const r = run(socket, ["new-window", "-P", "-F", "#{pane_id}", "-t", `=${session}:`, "-n", name, "-c", dir, command]);
  return { pane: r.ok ? r.out.trim() : null, err: r.err.trim() };
}

export function setPaneOption(ref: PaneRef, option: string, value: string): boolean {
  return run(ref.socket, ["set-option", "-p", "-t", ref.pane, option, value]).ok;
}

export function unsetPaneOption(ref: PaneRef, option: string): boolean {
  return run(ref.socket, ["set-option", "-p", "-u", "-t", ref.pane, option]).ok;
}

/**
 * Record a helper's owner on its pane, or clear it (owner null): the pane
 * becomes the user's. Both options go, so nothing inherited marks it again.
 */
export function setPaneOwner(ref: PaneRef, owner: string | null): boolean {
  if (!owner) {
    const a = unsetPaneOption(ref, OWNER_OPTION);
    return unsetPaneOption(ref, OWNER_PANE_OPTION) && a;
  }
  return setPaneOption(ref, OWNER_OPTION, owner) && setPaneOption(ref, OWNER_PANE_OPTION, ref.pane);
}
