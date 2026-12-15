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
  // only on the very pane spawn-peer.sh started: a pane split off later is not a helper
  return { title, window, session, command, owner: ownerPane === id ? owner : "" };
}

/** Pane options set by spawn-peer.sh: who started a helper, and the helper's own pane id. */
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
