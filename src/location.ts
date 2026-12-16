/**
 * Where a folder belongs: its repository, the main checkout behind a git
 * worktree, and the project's own settings file (`.abx-project`).
 *
 * A worktree is a second checkout of the same repository, often far from it
 * (e.g. ~/.local/share/claude-worktrees/<repo>/<branch>). ABX treats it as the
 * main checkout's project: same project name, same declared path, same tmux
 * session for helpers. Only the working directory of a session stays the
 * worktree.
 */
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import YAML from "yaml";

export const PROJECT_FILE = ".abx-project";

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const LABEL_MAX = 40;

/** The settings a project keeps in its own folder. Every field is optional. */
export interface ProjectFile {
  /** The file itself. */
  file: string;
  /** The folder it stands for (a worktree's file stands for the main checkout's folder). */
  dir: string;
  /** Project name: the identity in addresses and the graph. */
  name?: string;
  /** How monitors show it. */
  label?: string;
  hue?: number;
  desk?: boolean;
  /** Helper sessions (`abx spawn`). */
  spawn: { tmux_session?: string; harness?: "claude" | "codex"; args?: string };
  errors: string[];
  warnings: string[];
}

export const PROJECT_FILE_TEMPLATE = (o: { name: string; label?: string | null; hue?: number | null; session?: string | null }) => `# ABX project settings for this folder and everything below it.
# Kept with the project; ABX reads it when a session starts here (or below)
# and registers the project in your project graph (abx project path).
# Fields set here win over the graph; leave one out to manage it there.
# Relations between projects stay in the graph (agents keep them).

# The project's name: its identity in addresses (name/session) and the graph.
# Change it and the next session that starts here renames the project
# (relations follow; running sessions keep the old name until they restart).
name: ${o.name}

# How monitors show it: a display name (max ${LABEL_MAX} characters) and a colour hue (0-359).
${o.label ? `label: ${JSON.stringify(o.label)}` : "# label: My Project"}
${o.hue != null ? `hue: ${o.hue}` : "# hue: 210"}

# desk: true   # a place where you work across projects: it may talk with every project

# Helper sessions started for this project (abx spawn, spawn-peer.sh).
spawn:
  # tmux session their windows open in. Default: a tmux session started in this
  # folder, else one named after the folder, else a new one of that name.
  ${o.session ? `tmux_session: ${JSON.stringify(o.session)}` : "# tmux_session: my-project"}
  # harness: claude          # claude or codex
  # args: "--model sonnet"   # extra harness arguments
`;

/** Parse a `.abx-project` file's text. `dir` is the folder it stands for. */
export function parseProjectFile(text: string, file: string, dir: string): ProjectFile {
  const pf: ProjectFile = { file, dir, spawn: {}, errors: [], warnings: [] };
  let doc: any;
  try {
    doc = YAML.parse(text) ?? {};
  } catch (e: any) {
    pf.errors.push(`YAML: ${e.message}`);
    return pf;
  }
  if (typeof doc !== "object" || Array.isArray(doc)) {
    pf.errors.push("top level must be a mapping");
    return pf;
  }
  for (const k of Object.keys(doc)) if (!["name", "label", "hue", "desk", "spawn"].includes(k)) pf.warnings.push(`unknown key "${k}" ignored`);
  if (doc.name != null) {
    const n = String(doc.name).trim();
    if (NAME_RE.test(n)) pf.name = n;
    else pf.errors.push(`name: "${n}" is not a valid project name (letters, digits, . _ -; max 64)`);
  }
  if (doc.label != null && String(doc.label).trim()) pf.label = String(doc.label).replace(/\s+/g, " ").trim().slice(0, LABEL_MAX);
  if (doc.hue != null) {
    const h = Number(doc.hue);
    if (Number.isFinite(h) && h >= 0 && h < 360) pf.hue = Math.round(h);
    else pf.warnings.push("hue: use a number from 0 to 359 (ignored)");
  }
  if (doc.desk != null) {
    if (typeof doc.desk === "boolean") pf.desk = doc.desk;
    else pf.warnings.push("desk: use true or false (ignored)");
  }
  const sp = doc.spawn;
  if (sp != null) {
    if (typeof sp !== "object" || Array.isArray(sp)) pf.warnings.push("spawn: must be a mapping (ignored)");
    else {
      for (const k of Object.keys(sp)) if (!["tmux_session", "harness", "args"].includes(k)) pf.warnings.push(`spawn: unknown key "${k}" ignored`);
      if (sp.tmux_session != null && String(sp.tmux_session).trim()) pf.spawn.tmux_session = String(sp.tmux_session).trim();
      if (sp.harness != null) {
        if (sp.harness === "claude" || sp.harness === "codex") pf.spawn.harness = sp.harness;
        else pf.warnings.push(`spawn.harness: use claude or codex (got "${sp.harness}", ignored)`);
      }
      if (sp.args != null) pf.spawn.args = String(sp.args);
    }
  }
  return pf;
}

/** Read the `.abx-project` in `dir` (not above it), or null. */
export function readProjectFile(dir: string, standsFor = dir): ProjectFile | null {
  const file = join(dir, PROJECT_FILE);
  try {
    if (!statSync(file).isFile()) return null;
    return parseProjectFile(readFileSync(file, "utf8"), file, standsFor);
  } catch {
    return null;
  }
}

function real(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

/** Nearest enclosing directory with a .git entry (repository or worktree root). */
export function repoRoot(dir: string): string | null {
  let d = resolve(dir);
  for (;;) {
    if (existsSync(join(d, ".git"))) return d;
    const up = dirname(d);
    if (up === d) return null;
    d = up;
  }
}

/**
 * The main checkout behind a linked worktree root (whose `.git` is a file
 * "gitdir: <repo>/.git/worktrees/<id>"), or null when `root` is not a
 * linked worktree (or its repository is bare).
 */
export function worktreeMain(root: string): string | null {
  const dotgit = join(root, ".git");
  try {
    if (!statSync(dotgit).isFile()) return null;
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotgit, "utf8"));
    if (!m) return null;
    const gitdir = isAbsolute(m[1]!) ? m[1]! : resolve(root, m[1]!);
    const cdFile = join(gitdir, "commondir");
    const common = existsSync(cdFile) ? resolve(gitdir, readFileSync(cdFile, "utf8").trim()) : null;
    if (!common || basename(common) !== ".git") return null;
    const main = dirname(common);
    return existsSync(main) && main !== root ? main : null;
  } catch {
    return null;
  }
}

export interface Location {
  /** The folder asked about, as given (resolved). */
  dir: string;
  /** Its repository root: the main checkout when `dir` is in a linked worktree. */
  root: string | null;
  /** The worktree root, when `dir` is in a linked worktree. */
  worktree: string | null;
  /** `dir` seen from the main checkout (the same relative place), when in a worktree. */
  mainDir: string;
  /** The nearest `.abx-project` (main checkout first, then the worktree). */
  file: ProjectFile | null;
}

function findFileUp(dir: string, standsFor: (d: string) => string): ProjectFile | null {
  let d = dir;
  for (;;) {
    const pf = readProjectFile(d, standsFor(d));
    if (pf) return pf;
    const up = dirname(d);
    if (up === d) return null;
    d = up;
  }
}

/** Where `dir` belongs (no side effects; missing folders give an empty answer). */
export function locate(dir: string): Location {
  const d = resolve(dir);
  const r = repoRoot(d);
  const main = r ? worktreeMain(r) : null;
  if (!r || !main) return { dir: d, root: r, worktree: null, mainDir: d, file: findFileUp(d, (x) => x) };
  const rel = relative(r, d);
  const mainDir = rel ? join(main, rel) : main;
  // the main checkout's file is the project's; a worktree's own copy (its
  // branch's version) counts only when the main checkout has none
  const inWorktree = (x: string) => x === r || x.startsWith(r + sep);
  const file =
    findFileUp(existsSync(mainDir) ? mainDir : main, (x) => x) ??
    findFileUp(d, (x) => (inWorktree(x) ? (relative(r, x) ? join(main, relative(r, x)) : main) : x));
  return { dir: d, root: main, worktree: r, mainDir, file };
}

/** Same folder? (symlinks resolved: ~/dev -> ~/sync/dev) */
export function sameDir(a: string, b: string): boolean {
  return a === b || real(a) === real(b);
}

export { real as realPath };
