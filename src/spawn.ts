/**
 * abx spawn: start a helper session (Claude Code or Codex) in a tmux window.
 *
 * Where the window goes, first match wins:
 *   1. --session (or $ABX_SPAWN_SESSION);
 *   2. `spawn.tmux_session` in the project's `.abx-project`;
 *   3. a tmux session started in the project's folder (`session_path`,
 *      symlinks resolved): the project's `.abx-project` folder, its declared
 *      path, its repository root (a worktree counts as its main checkout);
 *   4. a tmux session named after that folder;
 *   5. a new tmux session of that name, started there.
 * The window itself works in the target folder (a worktree stays a worktree).
 */
import { existsSync, statSync } from "node:fs";
import { basename } from "node:path";
import { deriveProject, expandPath, type Graph } from "./graph.ts";
import { locate, PROJECT_FILE, sameDir } from "./location.ts";
import * as tmux from "./tmux.ts";

export type SpawnHarness = "claude" | "codex";

export interface SpawnInput {
  /** A folder, or the name of a declared project (its path). */
  target: string;
  name: string;
  harness?: SpawnHarness | null;
  session?: string | null;
  project?: string | null;
  args?: string | null;
  owner?: string | null;
  /** tmux server socket; null = the default server. */
  tmux?: string | null;
}

export interface SpawnPlan {
  name: string;
  dir: string;
  harness: SpawnHarness;
  project: { name: string; how: string; forced: boolean };
  /** The project's folder: where a new tmux session starts. */
  home: string;
  worktree: string | null;
  file: string | null;
  session: { name: string; how: string; exists: boolean };
  command: string;
  owner: string | null;
  tmux: string | null;
}

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Work out where and how a helper would start. Reads tmux and the disk; changes nothing. */
export function planSpawn(g: Graph, inp: SpawnInput): SpawnPlan {
  if (!NAME_RE.test(inp.name)) throw new Error(`bad name "${inp.name}" (letters, digits, . _ -)`);
  let dir: string;
  const asPath = expandPath(inp.target);
  // the folder as given, not its real path: Claude Code remembers trusted
  // folders by the path they were opened at (~/dev/x, a link, is not ~/sync/dev/x)
  if (isDir(asPath)) dir = asPath;
  else if (g.projects[inp.target]?.path && isDir(g.projects[inp.target]!.path!)) dir = g.projects[inp.target]!.path!;
  else throw new Error(`"${inp.target}" is neither a folder nor a declared project with a path`);

  const loc = locate(dir);
  const pf = loc.file;
  const d = deriveProject(g, { project: inp.project ?? null, cwd: dir });
  const declared = g.projects[d.project]?.path ?? null;
  const anchors = [...new Set([pf?.name === d.project ? pf.dir : null, declared, loc.root, loc.mainDir, dir].filter((x): x is string => !!x && existsSync(x)))];
  const home = anchors[0] ?? dir;

  const harness: SpawnHarness = inp.harness ?? pf?.spawn.harness ?? "claude";
  if (harness !== "claude" && harness !== "codex") throw new Error("harness must be claude or codex");
  const args = inp.args ?? pf?.spawn.args ?? "";

  const sock = inp.tmux ?? null;
  const sessions = tmux.listSessions(sock);
  let session: SpawnPlan["session"];
  const fromFile = pf?.spawn.tmux_session && pf.name === d.project ? pf.spawn.tmux_session : null;
  if (inp.session) {
    const n = tmux.tmuxSessionName(inp.session);
    session = { name: n, how: "asked for", exists: sessions.some((s) => s.name === n) };
  } else if (fromFile) {
    const n = tmux.tmuxSessionName(fromFile);
    session = { name: n, how: `${PROJECT_FILE} (${pf!.file})`, exists: sessions.some((s) => s.name === n) };
  } else {
    let found: SpawnPlan["session"] | null = null;
    for (const a of anchors) {
      const own = tmux.tmuxSessionName(basename(a));
      const hits = sessions.filter((s) => s.path && sameDir(s.path, a));
      if (!hits.length) continue;
      // several sessions in one folder: the one named after it, else the busiest
      hits.sort((x, y) => Number(y.name === own) - Number(x.name === own) || y.windows - x.windows || x.name.localeCompare(y.name));
      found = { name: hits[0]!.name, how: `started in ${a}`, exists: true };
      break;
    }
    if (!found) {
      const n = tmux.tmuxSessionName(basename(home));
      found = sessions.some((s) => s.name === n) ? { name: n, how: "named after the folder", exists: true } : { name: n, how: `new, in ${home}`, exists: false };
    }
    session = found;
  }

  const env = [`ABX_NAME=${q(inp.name)}`, inp.project ? `ABX_PROJECT=${q(inp.project)}` : ""].filter(Boolean).join(" ");
  const run = harness === "claude" ? `claude ${args} --dangerously-load-development-channels server:abx` : `codex ${args}`;
  return {
    name: inp.name,
    dir,
    harness,
    project: { name: d.project, how: d.how, forced: !!inp.project },
    home,
    worktree: loc.worktree,
    file: pf?.file ?? null,
    session,
    command: `env ${env} ${run.replace(/\s+/g, " ").trim()}`,
    owner: inp.owner ?? null,
    tmux: sock,
  };
}

export interface SpawnResult {
  ok: boolean;
  pane: string | null;
  /** 0 started; 1 failed; 3 waiting on a trust prompt (the brief was not sent). */
  code: number;
  notes: string[];
}

/** Start the planned helper; confirm the ABX dev-channel prompt; send the brief as its first prompt. */
export async function runSpawn(plan: SpawnPlan, brief: string | null, opts: { waitMs?: number } = {}): Promise<SpawnResult> {
  const notes: string[] = [];
  const sock = plan.tmux;
  if (!plan.session.exists) {
    const r = tmux.newSession(sock, plan.session.name, plan.home);
    if (!r.ok && !tmux.listSessions(sock).some((s) => s.name === plan.session.name)) return { ok: false, pane: null, code: 1, notes: [`could not start tmux session ${plan.session.name}: ${r.err}`] };
    notes.push(`started tmux session ${plan.session.name} in ${plan.home}`);
  }
  const w = tmux.newWindow(sock, plan.session.name, plan.name, plan.dir, plan.command);
  if (!w.pane) return { ok: false, pane: null, code: 1, notes: [...notes, `could not open a window in ${plan.session.name}: ${w.err}`] };
  const ref = { pane: w.pane, socket: sock };
  // pane options, and the pane id with them: a pane split off this window later is not this helper
  if (plan.owner) {
    tmux.setPaneOption(ref, tmux.OWNER_OPTION, plan.owner);
    tmux.setPaneOption(ref, tmux.OWNER_PANE_OPTION, w.pane);
  }
  notes.push(
    `started ${plan.harness} as ${plan.name} (project ${plan.project.name}) in ${plan.dir}, tmux session ${plan.session.name}, pane ${w.pane}${plan.owner ? `, helper of ${plan.owner}` : ""}`,
  );

  // wait for the UI; confirm the ABX dev-channel prompt; stop at anything else
  const deadline = Date.now() + (opts.waitMs ?? 30_000);
  let ready = false;
  while (Date.now() < deadline) {
    await Bun.sleep(500);
    const screen = tmux.capture(ref) ?? "";
    if (screen.includes("I am using this for local development")) {
      tmux.sendKeys(ref, "Enter");
      continue;
    }
    if (/trust this folder|do you trust|New MCP server found/i.test(screen)) {
      return { ok: true, pane: w.pane, code: 3, notes: [...notes, `pane ${w.pane} is waiting for you to answer a trust prompt; the brief is not sent`] };
    }
    if (/^(❯|›)/m.test(screen)) {
      ready = true;
      break;
    }
  }
  if (brief?.trim()) {
    if (!ready) notes.push("the prompt did not show in time; sending the brief anyway");
    // a brief is the first prompt of the session; send it as one line
    await tmux.typeLine(ref, brief.replace(/\s*\n\s*/g, " ").trim(), 300);
    notes.push("brief sent");
  }
  return { ok: true, pane: w.pane, code: 0, notes };
}

/** One line per fact, for `abx spawn --dry-run`. */
export function describePlan(p: SpawnPlan): string {
  return [
    `name:     ${p.name}`,
    `harness:  ${p.harness}`,
    `folder:   ${p.dir}${p.worktree ? "  (a worktree)" : ""}`,
    `project:  ${p.project.name}  (${p.project.forced ? "asked for" : p.project.how})`,
    `tmux:     session ${p.session.name}  (${p.session.how}${p.session.exists ? "" : "; will be created"})`,
    `settings: ${p.file ?? `none (abx project init in ${p.home} to add ${PROJECT_FILE})`}`,
    `owner:    ${p.owner ?? "(none: not run from an ABX session)"}`,
    `command:  ${p.command}`,
  ].join("\n");
}
