import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, resolve, sep } from "node:path";
import YAML from "yaml";
import { HUMAN } from "./types.ts";
import { locate, PROJECT_FILE, type ProjectFile } from "./location.ts";

/**
 * Layer 1 of the ABX graph: the project dependency graph (stable, YAML).
 *
 *   cross_project: dependencies    # dependencies | open
 *   projects:
 *     app:
 *       path: ~/dev/app
 *       upstream: [api]            # app depends on api
 *       label: Storefront          # how monitors show it (the name stays the id)
 *       hue: 210                   # its colour there, 0-359
 *     workbench:
 *       desk: true                 # a central desk: may talk to every project
 *     api:
 *       path: ~/dev/api
 *       formerly: [backend]        # earlier names: their history is this project's
 *   links:
 *     - docs <-> app               # non-dependency pairs that may talk
 *
 * Policy (nothing here restricts a project internally):
 * - sessions of the same project may always message each other;
 * - sessions of two projects may message each other, both ways, when one
 *   project is a direct upstream of the other, or a link joins them;
 * - the human is always reachable and can reach everyone;
 * - a desk project (desk: true) is where the human works across projects:
 *   its sessions and every other project may message each other, with no
 *   dependency or link. Monitors draw desks apart, above the layers.
 *
 * Layer 2 (session topology inside a project: roles, focus, flows) is
 * runtime state in the broker DB; see src/team.ts.
 */

export type CrossProject = "dependencies" | "open";
/** What agents may do to the project graph: add new relations directly, or only propose. */
export type AgentChanges = "add" | "propose";

export interface ProjectSpec {
  name: string;
  path: string | null; // absolute, ~ expanded
  upstream: string[];
  note?: string;
  /** Display name in monitors. The key in `projects` stays the identity (addresses use it). */
  label?: string;
  /** Display colour in monitors: a hue, 0-359. */
  hue?: number;
  /** A central desk: may message every project (and be messaged by it), outside the dependency layers. */
  desk?: boolean;
  /** Names it had before (a rename, a moved folder, a merge): history under them is this project's. */
  formerly?: string[];
}

/** What happens to Claude Code's own SendMessage between ABX sessions. */
export type NativeMessages = "redirect" | "guard" | "allow";

export interface LinkSpec {
  a: string;
  b: string;
  raw: string;
}

export interface Graph {
  cross_project: CrossProject;
  agent_changes: AgentChanges;
  auto_declare: boolean;
  native_messages: NativeMessages;
  projects: Record<string, ProjectSpec>;
  links: LinkSpec[];
  source: string | null;
  errors: string[];
  warnings: string[];
}

export type Relation = "self" | "human" | "same-project" | "upstream" | "downstream" | "link" | "desk" | "open" | "none";

export interface Decision {
  allowed: boolean;
  rule: string;
  relation: Relation;
}

export const DEFAULT_GRAPH_YAML = `# ABX project graph. Edit freely (or use \`abx project ...\`); abxd reloads on change.
#
# Sessions in the same project can always message each other.
# Sessions in different projects can message each other (both ways) only when
# one project is a direct upstream of the other, or a link joins them.
# The human can always reach, and be reached by, every session.
# A project marked "desk: true" (where you work across projects) may talk with
# every project, and every project with it.
#
# cross_project: dependencies   only along dependency edges and links (default)
#                open           any project may message any other
cross_project: dependencies
#
# Agents keep this file up to date; you rarely need to.
# agent_changes: add       agents add new relations directly (default);
#                          removing or contradicting one is proposed to you
#                propose   every agent change is a proposal
# auto_declare: true       a session started in a git repository declares its
#                          project here (name and path) on first sight
agent_changes: add
auto_declare: true
#
# native_messages: guard     Claude Code's own SendMessage between sessions keeps its
#                            native transport; ABX checks it against this graph and
#                            records it (default)
#                  redirect  SendMessage to another ABX session is refused with a
#                            pointer to abx_send (all traffic through ABX)
#                  allow     SendMessage always allowed (still recorded)
native_messages: guard

projects: {}
#  app:
#    path: ~/dev/app          # sessions started under this path belong to "app"
#    upstream: [api]          # app depends on api
#  api:
#    path: ~/dev/api
#    upstream: [shared]
#  workbench:
#    desk: true               # a central desk: talks with every project

links: []
#  - docs <-> app             # projects that coordinate without a dependency
`;

const LABEL_MAX = 40;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const LINK_RE = /^\s*("?)([^\s"]+)\1\s*(<->|--|->|<-)\s*("?)([^\s"]+)\4\s*$/;

export function splitAddr(addr: string): { project: string; name: string } {
  if (addr === HUMAN) return { project: "", name: HUMAN };
  const i = addr.indexOf("/");
  if (i < 0) return { project: "default", name: addr };
  return { project: addr.slice(0, i), name: addr.slice(i + 1) };
}

export function projectOf(addr: string): string {
  return splitAddr(addr).project;
}

export function expandPath(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return resolve(homedir(), p.slice(2));
  return resolve(p);
}

function emptyGraph(source: string | null, errors: string[] = []): Graph {
  return { cross_project: "dependencies", agent_changes: "add", auto_declare: true, native_messages: "guard", projects: {}, links: [], source, errors, warnings: [] };
}

function asList(v: unknown, where: string, errors: string[]): string[] {
  if (v == null) return [];
  if (typeof v === "string") return [v];
  if (!Array.isArray(v)) {
    errors.push(`${where}: must be a list`);
    return [];
  }
  return v.map(String);
}

export function parseGraph(text: string, source: string | null = null): Graph {
  let doc: any;
  try {
    doc = YAML.parse(text) ?? {};
  } catch (e: any) {
    return emptyGraph(source, [`YAML: ${e.message}`]);
  }
  if (typeof doc !== "object" || Array.isArray(doc)) return emptyGraph(source, ["top level must be a mapping"]);
  const errors: string[] = [];
  const warnings: string[] = [];
  const g = emptyGraph(source, errors);
  g.warnings = warnings;

  const cp = doc.cross_project ?? "dependencies";
  if (cp === "dependencies" || cp === "open") g.cross_project = cp;
  else errors.push(`cross_project: use dependencies or open (got "${cp}")`);

  const ac = doc.agent_changes ?? "add";
  if (ac === "add" || ac === "propose") g.agent_changes = ac;
  else errors.push(`agent_changes: use add or propose (got "${ac}")`);
  const nm = doc.native_messages ?? "guard";
  if (nm === "redirect" || nm === "guard" || nm === "allow") g.native_messages = nm;
  else errors.push(`native_messages: use redirect, guard or allow (got "${nm}")`);
  if (doc.auto_declare != null) {
    if (typeof doc.auto_declare === "boolean") g.auto_declare = doc.auto_declare;
    else errors.push("auto_declare: use true or false");
  }

  for (const k of Object.keys(doc)) {
    if (!["cross_project", "agent_changes", "auto_declare", "native_messages", "projects", "links"].includes(k)) warnings.push(`unknown key "${k}" ignored`);
  }

  const projects = doc.projects ?? {};
  if (typeof projects !== "object" || Array.isArray(projects)) errors.push("projects: must be a mapping");
  else {
    for (const [name, raw] of Object.entries(projects)) {
      if (!NAME_RE.test(name)) {
        errors.push(`projects.${name}: invalid name (letters, digits, . _ -)`);
        continue;
      }
      const spec: any = raw ?? {};
      if (typeof spec !== "object" || Array.isArray(spec)) {
        errors.push(`projects.${name}: must be a mapping`);
        continue;
      }
      const upstream = asList(spec.upstream, `projects.${name}.upstream`, errors);
      for (const u of upstream) {
        if (!NAME_RE.test(u)) errors.push(`projects.${name}.upstream: invalid project name "${u}"`);
        if (u === name) errors.push(`projects.${name}.upstream: a project cannot depend on itself`);
      }
      g.projects[name] = {
        name,
        path: spec.path ? expandPath(String(spec.path)) : null,
        upstream: [...new Set(upstream)],
        ...(spec.note ? { note: String(spec.note) } : {}),
      };
      if (spec.label != null && String(spec.label).trim()) g.projects[name]!.label = String(spec.label).trim().slice(0, LABEL_MAX);
      if (spec.hue != null) {
        const h = Number(spec.hue);
        if (Number.isFinite(h)) g.projects[name]!.hue = ((Math.round(h) % 360) + 360) % 360;
        else warnings.push(`projects.${name}.hue: use a number from 0 to 359 (ignored)`);
      }
      if (spec.desk != null) {
        if (typeof spec.desk === "boolean") { if (spec.desk) g.projects[name]!.desk = true; }
        else warnings.push(`projects.${name}.desk: use true or false (ignored)`);
      }
      if (spec.formerly != null) {
        const was = asList(spec.formerly, `projects.${name}.formerly`, warnings).filter((x) => {
          if (NAME_RE.test(x) && x !== name) return true;
          warnings.push(`projects.${name}.formerly: "${x}" ignored`);
          return false;
        });
        if (was.length) g.projects[name]!.formerly = [...new Set(was)];
      }
    }
  }
  const claimed = new Map<string, string>();
  for (const p of Object.values(g.projects)) {
    for (const x of p.formerly ?? []) {
      if (g.projects[x]) warnings.push(`projects.${p.name}.formerly: "${x}" is a project of its own; the alias is ignored`);
      else if (claimed.has(x)) warnings.push(`projects.${p.name}.formerly: "${x}" is already a former name of ${claimed.get(x)}`);
      else claimed.set(x, p.name);
    }
  }

  for (const item of asList(doc.links, "links", errors)) {
    const m = LINK_RE.exec(item);
    if (!m) {
      errors.push(`links: cannot parse "${item}" (use "a <-> b")`);
      continue;
    }
    if (m[3] !== "<->" && m[3] !== "--") warnings.push(`links: "${item}" is treated as two-way`);
    g.links.push({ a: m[2]!, b: m[5]!, raw: `${m[2]} <-> ${m[5]}` });
  }

  for (const p of Object.values(g.projects)) {
    for (const u of p.upstream) if (!g.projects[u]) warnings.push(`projects.${p.name}.upstream: "${u}" is not declared (matched by name only)`);
  }
  const cycle = dependencyCycle(g);
  if (cycle) warnings.push(`dependency cycle: ${cycle.join(" -> ")}`);
  return g;
}

export function loadGraph(file: string): Graph {
  if (!existsSync(file)) return emptyGraph(null);
  return parseGraph(readFileSync(file, "utf8"), file);
}

// ---------- queries ----------

/**
 * Former project names and the project each one is now (from `formerly`).
 * A name that is a project of its own is never an alias.
 */
export function aliasMap(g: Graph): Map<string, string> {
  const m = new Map<string, string>();
  for (const p of Object.values(g.projects)) for (const x of p.formerly ?? []) if (!g.projects[x] && !m.has(x)) m.set(x, p.name);
  return m;
}

/** All project names known to the graph (declared or named as an upstream / link end). */
export function projectNames(g: Graph): string[] {
  const s = new Set<string>(Object.keys(g.projects));
  for (const p of Object.values(g.projects)) for (const u of p.upstream) s.add(u);
  for (const l of g.links) s.add(l.a), s.add(l.b);
  return [...s].sort();
}

export function upstreamOf(g: Graph, project: string): string[] {
  return g.projects[project]?.upstream ?? [];
}

export function downstreamOf(g: Graph, project: string): string[] {
  return Object.values(g.projects)
    .filter((p) => p.upstream.includes(project))
    .map((p) => p.name)
    .sort();
}

export function linksOf(g: Graph, project: string): string[] {
  const out = new Set<string>();
  for (const l of g.links) {
    if (l.a === project) out.add(l.b);
    if (l.b === project) out.add(l.a);
  }
  return [...out].sort();
}

export const isDesk = (g: Graph, project: string): boolean => !!g.projects[project]?.desk;

/** Desk projects, sorted. */
export function desksOf(g: Graph): string[] {
  return Object.values(g.projects).filter((p) => p.desk).map((p) => p.name).sort();
}

/** How project `to` relates to project `from`. A dependency or link wins over a desk. */
export function relation(g: Graph, from: string, to: string): Relation {
  if (from === to) return "same-project";
  if (upstreamOf(g, from).includes(to)) return "upstream";
  if (upstreamOf(g, to).includes(from)) return "downstream";
  if (linksOf(g, from).includes(to)) return "link";
  if (isDesk(g, from) || isDesk(g, to)) return "desk";
  return "none";
}

/** Policy decision for a message from -> to (addresses project/name or human). */
export function decide(g: Graph, from: string, to: string): Decision {
  if (from === to) return { allowed: false, rule: "a session cannot message itself", relation: "self" };
  if (from === HUMAN || to === HUMAN) return { allowed: true, rule: "the human is always reachable", relation: "human" };
  const fp = projectOf(from);
  const tp = projectOf(to);
  const rel = relation(g, fp, tp);
  switch (rel) {
    case "same-project":
      return { allowed: true, rule: `same project (${fp})`, relation: rel };
    case "upstream":
      return { allowed: true, rule: `${tp} is upstream of ${fp}`, relation: rel };
    case "downstream":
      return { allowed: true, rule: `${tp} is downstream of ${fp}`, relation: rel };
    case "link":
      return { allowed: true, rule: `link ${fp} <-> ${tp}`, relation: rel };
    case "desk":
      return { allowed: true, rule: `${isDesk(g, fp) ? fp : tp} is a desk: it talks with every project`, relation: rel };
  }
  if (g.cross_project === "open") return { allowed: true, rule: "cross_project: open", relation: "open" };
  return {
    allowed: false,
    rule: `${fp} and ${tp} have no dependency or link; the human can add one with: abx project depend ${fp} ${tp}`,
    relation: "none",
  };
}

/** Projects that `project` depends on, directly or not. */
export function upstreamClosure(g: Graph, project: string): Set<string> {
  const out = new Set<string>();
  const stack = [...upstreamOf(g, project)];
  while (stack.length) {
    const p = stack.pop()!;
    if (out.has(p)) continue;
    out.add(p);
    stack.push(...upstreamOf(g, p));
  }
  return out;
}

export type WantedRelation = "upstream" | "downstream" | "link";

/** The project-graph op that makes `other` the wanted relation of `mine`. */
export function relationOp(mine: string, other: string, rel: WantedRelation): ProjectOp {
  if (rel === "upstream") return { op: "depend", project: mine, upstream: other };
  if (rel === "downstream") return { op: "depend", project: other, upstream: mine };
  return { op: "link", a: mine, b: other };
}

/**
 * May an agent apply this new relation by itself? Only when the two projects
 * are unrelated so far and it creates no dependency cycle. Otherwise the
 * human decides.
 */
export function judgeAgentRelation(g: Graph, mine: string, other: string, rel: WantedRelation): { verdict: "exists" | "apply" | "propose"; why: string } {
  let cur = relation(g, mine, other);
  if (cur === "desk") {
    if (rel === "link") return { verdict: "exists", why: `${isDesk(g, mine) ? mine : other} is a desk: it talks with every project, no link needed` };
    cur = "none";
  }
  if (cur === rel) return { verdict: "exists", why: `${other} is already ${rel === "link" ? "linked to" : `${rel} of`} ${mine}` };
  if (cur !== "none") return { verdict: "propose", why: `${other} is currently ${cur === "link" ? "linked to" : `${cur} of`} ${mine}; changing an existing relation is the human's call` };
  if (rel === "upstream" && upstreamClosure(g, other).has(mine)) return { verdict: "propose", why: `${other} already depends on ${mine} (indirectly); this would make a cycle` };
  if (rel === "downstream" && upstreamClosure(g, mine).has(other)) return { verdict: "propose", why: `${mine} already depends on ${other} (indirectly); this would make a cycle` };
  if (g.agent_changes === "propose") return { verdict: "propose", why: "agent_changes: propose" };
  return { verdict: "apply", why: "new relation" };
}

/** Projects a session of `project` may reach, with how. */
export function reachableProjects(g: Graph, project: string): { project: string; relation: Relation }[] {
  const out: { project: string; relation: Relation }[] = [];
  for (const u of upstreamOf(g, project)) out.push({ project: u, relation: "upstream" });
  for (const d of downstreamOf(g, project)) out.push({ project: d, relation: "downstream" });
  for (const l of linksOf(g, project)) if (!out.some((x) => x.project === l)) out.push({ project: l, relation: "link" });
  const desks = isDesk(g, project) ? projectNames(g).filter((p) => p !== project) : desksOf(g).filter((p) => p !== project);
  for (const d of desks) if (!out.some((x) => x.project === d)) out.push({ project: d, relation: "desk" });
  return out;
}

/** Declared project whose path contains `dir` (longest match). */
export function projectForPath(g: Graph, dir: string | null | undefined): string | null {
  if (!dir) return null;
  const d = resolve(dir);
  let best: { name: string; len: number } | null = null;
  for (const p of Object.values(g.projects)) {
    if (!p.path) continue;
    if (d === p.path || d.startsWith(p.path.endsWith(sep) ? p.path : p.path + sep)) {
      if (!best || p.path.length > best.len) best = { name: p.name, len: p.path.length };
    }
  }
  return best?.name ?? null;
}

/** Turn arbitrary text (a folder name, a window title) into a valid name. */
export function cleanName(s: string | undefined | null): string | null {
  if (!s) return null;
  const t = s
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[^A-Za-z0-9]+/, "")
    .replace(/-+$/, "")
    .slice(0, 64);
  return t || null;
}

/**
 * Project of a session, first match wins:
 * explicit name (ABX_PROJECT); else the nearest of the folder's `.abx-project`
 * and the declared project whose path holds it (the deeper folder wins, the
 * file on a tie); else the repository's folder name; else the folder name.
 * A linked git worktree counts as its main checkout.
 */
export function deriveProject(
  g: Graph,
  inp: { project?: string | null; root?: string | null; cwd?: string | null },
): { project: string; how: string; file?: ProjectFile; root?: string } {
  const explicit = cleanName(inp.project);
  if (explicit) return { project: explicit, how: "ABX_PROJECT" };
  const at = inp.cwd ?? inp.root;
  const loc = at ? locate(at) : null;
  const root = loc?.root ?? inp.root ?? null;
  const declared =
    projectForPath(g, inp.cwd) ?? (loc ? projectForPath(g, loc.mainDir) : null) ?? projectForPath(g, inp.root) ?? (root ? projectForPath(g, root) : null);
  const file = loc?.file?.name ? loc.file : null;
  if (file && (!declared || (g.projects[declared]?.path?.length ?? 0) <= file.dir.length)) {
    return { project: file.name!, how: PROJECT_FILE, file, ...(root ? { root } : {}) };
  }
  if (declared) return { project: declared, how: "declared path" };
  if (root) {
    const n = cleanName(basename(root));
    if (n) return { project: n, how: "repository folder", root };
  }
  const n = inp.cwd ? cleanName(basename(inp.cwd)) : null;
  return n ? { project: n, how: "working folder" } : { project: "default", how: "fallback" };
}

export function dependencyCycle(g: Graph): string[] | null {
  const state = new Map<string, number>(); // 1 visiting, 2 done
  const stack: string[] = [];
  const visit = (n: string): string[] | null => {
    state.set(n, 1);
    stack.push(n);
    for (const u of upstreamOf(g, n)) {
      if (state.get(u) === 1) return [...stack.slice(stack.indexOf(u)), u];
      if (!state.has(u)) {
        const c = visit(u);
        if (c) return c;
      }
    }
    stack.pop();
    state.set(n, 2);
    return null;
  };
  for (const n of Object.keys(g.projects)) {
    if (!state.has(n)) {
      const c = visit(n);
      if (c) return c;
    }
  }
  return null;
}

/**
 * Deadlock check on the wait-for graph. `waits` are existing edges
 * (sender waits on recipient). Returns the cycle if adding from->to closes one.
 */
export function findWaitCycle(waits: { from: string; to: string }[], from: string, to: string): string[] | null {
  const adj = new Map<string, string[]>();
  for (const w of waits) {
    if (!adj.has(w.from)) adj.set(w.from, []);
    adj.get(w.from)!.push(w.to);
  }
  const prev = new Map<string, string>();
  const queue = [to];
  const seen = new Set([to]);
  while (queue.length) {
    const cur = queue.shift()!;
    if (cur === from) {
      const path = [from];
      let p = from;
      while (p !== to) {
        p = prev.get(p)!;
        path.unshift(p);
      }
      return [from, ...path];
    }
    for (const nxt of adj.get(cur) ?? []) {
      if (!seen.has(nxt)) {
        seen.add(nxt);
        prev.set(nxt, cur);
        queue.push(nxt);
      }
    }
  }
  return null;
}

// ---------- editing (comment-preserving) ----------

export type ProjectOp =
  | { op: "add"; project: string; path?: string | null; upstream?: string[] }
  | { op: "remove"; project: string }
  | { op: "depend"; project: string; upstream: string }
  | { op: "undepend"; project: string; upstream: string }
  | { op: "link"; a: string; b: string }
  | { op: "unlink"; a: string; b: string }
  /** How monitors show a project. A field left out stays as it is; null clears it. */
  | { op: "style"; project: string; label?: string | null; hue?: number | null }
  /** Make a project a desk (it talks with every project), or an ordinary project again. */
  | { op: "desk"; project: string; on: boolean }
  /** Give a project a new name: its entry, and every upstream list and link that names it. */
  | { op: "rename"; project: string; to: string }
  /**
   * One project is another under an earlier name (a moved or renamed folder):
   * `project` becomes a former name of `into`, its relations move there, and
   * its history counts as `into`'s.
   */
  | { op: "merge"; project: string; into: string };

export function describeOp(c: ProjectOp): string {
  switch (c.op) {
    case "add":
      return `add project ${c.project}${c.path ? ` at ${c.path}` : ""}${c.upstream?.length ? ` (upstream: ${c.upstream.join(", ")})` : ""}`;
    case "remove":
      return `remove project ${c.project}`;
    case "depend":
      return `${c.project} depends on ${c.upstream} (${c.upstream} is upstream)`;
    case "undepend":
      return `${c.project} no longer depends on ${c.upstream}`;
    case "link":
      return `link ${c.a} <-> ${c.b}`;
    case "unlink":
      return `unlink ${c.a} <-> ${c.b}`;
    case "style": {
      const parts = [
        c.label === undefined ? "" : c.label === null ? "label cleared" : `label "${c.label}"`,
        c.hue === undefined ? "" : c.hue === null ? "colour cleared" : `hue ${c.hue}`,
      ].filter(Boolean);
      return `show ${c.project} with ${parts.join(", ") || "no change"}`;
    }
    case "desk":
      return c.on ? `make ${c.project} a desk (it talks with every project)` : `${c.project} is no longer a desk`;
    case "rename":
      return `rename project ${c.project} to ${c.to}`;
    case "merge":
      return `${c.project} is ${c.into} under an earlier name: merge it into ${c.into}`;
  }
}

/** Validate a project op's shape (from untrusted JSON). */
export function parseProjectOp(x: any): ProjectOp {
  const s = (v: unknown, what: string) => {
    if (typeof v !== "string" || !v.trim()) throw new Error(`${what} is required`);
    return v.trim();
  };
  switch (x?.op) {
    case "add":
      return { op: "add", project: s(x.project, "project"), path: x.path ?? null, upstream: Array.isArray(x.upstream) ? x.upstream.map(String) : [] };
    case "remove":
      return { op: "remove", project: s(x.project, "project") };
    case "depend":
    case "undepend":
      return { op: x.op, project: s(x.project, "project"), upstream: s(x.upstream, "upstream") };
    case "link":
    case "unlink":
      return { op: x.op, a: s(x.a, "a"), b: s(x.b, "b") };
    case "style": {
      const op: ProjectOp = { op: "style", project: s(x.project, "project") };
      if (x.label !== undefined) {
        const label = x.label === null ? "" : String(x.label).replace(/\s+/g, " ").trim();
        if (label.length > LABEL_MAX) throw new Error(`label is too long (max ${LABEL_MAX})`);
        op.label = label || null;
      }
      if (x.hue !== undefined) {
        if (x.hue === null || x.hue === "") op.hue = null;
        else {
          const h = Number(x.hue);
          if (!Number.isFinite(h) || h < 0 || h >= 360) throw new Error("hue must be a number from 0 to 359");
          op.hue = Math.round(h);
        }
      }
      return op;
    }
    case "desk":
      return { op: "desk", project: s(x.project, "project"), on: x.on !== false };
    case "rename":
      return { op: "rename", project: s(x.project, "project"), to: s(x.to, "to") };
    case "merge":
      return { op: "merge", project: s(x.project, "project"), into: s(x.into, "into") };
    default:
      throw new Error(`unknown project op "${x?.op}" (add, remove, depend, undepend, link, unlink, style, desk, rename, merge)`);
  }
}

function loadDoc(file: string): YAML.Document {
  const text = existsSync(file) ? readFileSync(file, "utf8") : DEFAULT_GRAPH_YAML;
  return YAML.parseDocument(text);
}

function saveDoc(file: string, doc: YAML.Document): void {
  mkdirSync(dirname(file), { recursive: true });
  const text = doc.toString();
  const check = parseGraph(text);
  if (check.errors.length) throw new Error(`refusing to write invalid graph: ${check.errors.join("; ")}`);
  writeFileSync(file, text);
}

export function initGraphFile(file: string): boolean {
  if (existsSync(file)) return false;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, DEFAULT_GRAPH_YAML);
  return true;
}

function ensureMap(doc: YAML.Document, key: string): YAML.YAMLMap {
  let node = doc.get(key, true) as any;
  if (!YAML.isMap(node)) {
    doc.set(key, doc.createNode({}));
    node = doc.get(key, true);
  }
  (node as YAML.YAMLMap).flow = false;
  return node as YAML.YAMLMap;
}

function ensureProject(doc: YAML.Document, project: string): YAML.YAMLMap {
  const projects = ensureMap(doc, "projects");
  let node = projects.get(project, true) as any;
  if (!YAML.isMap(node)) {
    projects.set(project, doc.createNode({}));
    node = projects.get(project, true);
  }
  return node as YAML.YAMLMap;
}

function checkName(n: string): void {
  if (!NAME_RE.test(n)) throw new Error(`invalid project name "${n}" (letters, digits, . _ -; max 64)`);
}

function tildePath(p: string): string {
  const abs = expandPath(p);
  const home = homedir();
  return abs === home ? "~" : abs.startsWith(home + sep) ? "~/" + abs.slice(home.length + 1) : abs;
}

/** Apply a project-graph change to the YAML file. Returns false when nothing changed. */
export function applyProjectOp(file: string, c: ProjectOp): boolean {
  const g = loadGraph(file);
  const doc = loadDoc(file);
  switch (c.op) {
    case "add": {
      checkName(c.project);
      const cur = g.projects[c.project];
      const node = ensureProject(doc, c.project);
      let changed = !cur;
      if (c.path && (!cur || cur.path !== expandPath(c.path))) {
        node.set("path", tildePath(c.path));
        changed = true;
      }
      for (const u of c.upstream ?? []) {
        checkName(u);
        if (u === c.project) throw new Error("a project cannot depend on itself");
        if (!(cur?.upstream ?? []).includes(u)) {
          addToSeq(doc, node, "upstream", u);
          changed = true;
        }
      }
      if (changed) saveDoc(file, doc);
      return changed;
    }
    case "remove": {
      const projects = doc.get("projects", true) as any;
      let changed = false;
      if (YAML.isMap(projects)) {
        const pm = projects as YAML.YAMLMap;
        if (pm.has(c.project)) {
          pm.delete(c.project);
          changed = true;
        }
        for (const it of pm.items) {
          if (YAML.isMap(it.value)) changed = removeFromSeq(it.value as YAML.YAMLMap, "upstream", c.project) || changed;
        }
      }
      changed = removeLinks(doc, (a, b) => a === c.project || b === c.project) || changed;
      if (changed) saveDoc(file, doc);
      return changed;
    }
    case "depend": {
      checkName(c.project);
      checkName(c.upstream);
      if (c.project === c.upstream) throw new Error("a project cannot depend on itself");
      if (upstreamOf(g, c.project).includes(c.upstream)) return false;
      addToSeq(doc, ensureProject(doc, c.project), "upstream", c.upstream);
      ensureProject(doc, c.upstream);
      saveDoc(file, doc);
      return true;
    }
    case "undepend": {
      const node = doc.getIn(["projects", c.project], true) as any;
      if (!YAML.isMap(node)) return false;
      const changed = removeFromSeq(node as YAML.YAMLMap, "upstream", c.upstream);
      if (changed) saveDoc(file, doc);
      return changed;
    }
    case "link": {
      checkName(c.a);
      checkName(c.b);
      if (c.a === c.b) throw new Error("cannot link a project to itself");
      if (linksOf(g, c.a).includes(c.b)) return false;
      let seq = doc.get("links", true) as any;
      if (!YAML.isSeq(seq)) {
        doc.set("links", doc.createNode([]));
        seq = doc.get("links", true);
      }
      (seq as YAML.YAMLSeq).flow = false;
      (seq as YAML.YAMLSeq).add(doc.createNode(`${c.a} <-> ${c.b}`));
      ensureProject(doc, c.a);
      ensureProject(doc, c.b);
      saveDoc(file, doc);
      return true;
    }
    case "unlink": {
      const changed = removeLinks(doc, (a, b) => (a === c.a && b === c.b) || (a === c.b && b === c.a));
      if (changed) saveDoc(file, doc);
      return changed;
    }
    case "style": {
      checkName(c.project);
      const cur = g.projects[c.project];
      const node = ensureProject(doc, c.project);
      let changed = false;
      const set = (key: "label" | "hue", want: string | number | null | undefined) => {
        if (want === undefined || (cur?.[key] ?? null) === want) return;
        if (want === null) node.delete(key); else node.set(key, want);
        changed = true;
      };
      set("label", c.label);
      set("hue", c.hue);
      if (changed) saveDoc(file, doc);
      return changed;
    }
    case "desk": {
      checkName(c.project);
      if (!!g.projects[c.project]?.desk === c.on) return false;
      const node = ensureProject(doc, c.project);
      if (c.on) node.set("desk", true); else node.delete("desk");
      saveDoc(file, doc);
      return true;
    }
    case "rename": {
      checkName(c.project);
      checkName(c.to);
      if (c.project === c.to) return false;
      if (!projectNames(g).includes(c.project)) throw new Error(`no project "${c.project}" in the graph`);
      if (projectNames(g).includes(c.to)) throw new Error(`a project "${c.to}" already exists; pick another name or remove it first`);
      const projects = doc.get("projects", true) as any;
      if (YAML.isMap(projects)) {
        for (const it of (projects as YAML.YAMLMap).items) {
          const key = it.key as any;
          if (YAML.isScalar(key) ? String(key.value) === c.project : String(key) === c.project) {
            it.key = YAML.isScalar(key) ? Object.assign(key, { value: c.to }) : doc.createNode(c.to);
            // the old name stays known: history under it is this project's
            if (YAML.isMap(it.value) && !(g.projects[c.project]?.formerly ?? []).includes(c.project)) addToSeq(doc, it.value as YAML.YAMLMap, "formerly", c.project);
          }
          if (YAML.isMap(it.value)) renameInSeq(it.value as YAML.YAMLMap, "upstream", c.project, c.to);
        }
      }
      const links = doc.get("links", true) as any;
      if (YAML.isSeq(links)) {
        for (const it of (links as YAML.YAMLSeq).items as any[]) {
          const m = YAML.isScalar(it) ? LINK_RE.exec(String(it.value)) : null;
          if (!m || (m[2] !== c.project && m[5] !== c.project)) continue;
          const a = m[2] === c.project ? c.to : m[2]!;
          const b = m[5] === c.project ? c.to : m[5]!;
          (it as YAML.Scalar).value = `${a} <-> ${b}`;
        }
      }
      saveDoc(file, doc);
      return true;
    }
    case "merge": {
      checkName(c.project);
      checkName(c.into);
      if (c.project === c.into) throw new Error("a project cannot be merged into itself");
      const old = g.projects[c.project];
      const target = g.projects[c.into];
      // a name that never was declared and has no relations: only the alias is new
      if (!old && !projectNames(g).includes(c.project)) {
        if ((target?.formerly ?? []).includes(c.project)) return false;
        addToSeq(doc, ensureProject(doc, c.into), "formerly", c.project);
        saveDoc(file, doc);
        return true;
      }
      if (!target) {
        // the project it merges into does not exist yet: a rename does it all
        return applyProjectOp(file, { op: "rename", project: c.project, to: c.into });
      }
      const into = ensureProject(doc, c.into);
      const has = new Set(target.upstream);
      for (const u of old?.upstream ?? []) if (u !== c.into && !has.has(u)) { addToSeq(doc, into, "upstream", u); has.add(u); }
      for (const x of [c.project, ...(old?.formerly ?? [])]) if (!(target.formerly ?? []).includes(x)) addToSeq(doc, into, "formerly", x);
      if (old?.path && !target.path) into.set("path", tildePath(old.path));
      if (old?.label && !target.label) into.set("label", old.label);
      if (old?.hue != null && target.hue == null) into.set("hue", old.hue);
      if (old?.desk && !target.desk) into.set("desk", true);
      const projects = doc.get("projects", true) as YAML.YAMLMap;
      projects.delete(c.project);
      for (const it of projects.items) {
        if (!YAML.isMap(it.value)) continue;
        const name = YAML.isScalar(it.key) ? String((it.key as YAML.Scalar).value) : String(it.key);
        const ups = g.projects[name]?.upstream ?? [];
        if (!ups.includes(c.project)) continue;
        // others that used the old name use the project it is now (once, and never itself)
        removeFromSeq(it.value as YAML.YAMLMap, "upstream", c.project);
        if (name !== c.into && !ups.includes(c.into)) addToSeq(doc, it.value as YAML.YAMLMap, "upstream", c.into);
      }
      const linked = new Set(linksOf(g, c.into));
      removeLinks(doc, (a, b) => a === c.project || b === c.project);
      for (const other of linksOf(g, c.project)) {
        if (other === c.into || linked.has(other)) continue;
        let seq = doc.get("links", true) as any;
        if (!YAML.isSeq(seq)) { doc.set("links", doc.createNode([])); seq = doc.get("links", true); }
        (seq as YAML.YAMLSeq).flow = false;
        (seq as YAML.YAMLSeq).add(doc.createNode(`${c.into} <-> ${other}`));
        linked.add(other);
      }
      saveDoc(file, doc);
      return true;
    }
  }
}

function renameInSeq(map: YAML.YAMLMap, key: string, from: string, to: string): void {
  const seq = map.get(key, true) as any;
  if (YAML.isScalar(seq)) {
    if (String((seq as YAML.Scalar).value) === from) (seq as YAML.Scalar).value = to;
    return;
  }
  if (!YAML.isSeq(seq)) return;
  for (const it of (seq as YAML.YAMLSeq).items as any[]) if (YAML.isScalar(it) && String(it.value) === from) (it as YAML.Scalar).value = to;
}

function addToSeq(doc: YAML.Document, map: YAML.YAMLMap, key: string, value: string): void {
  // a one-line project entry ({ label: X, desk: true }) would grow into a sprawling flow map: write it as a block
  if (key === "formerly") map.flow = false;
  let seq = map.get(key, true) as any;
  if (YAML.isScalar(seq)) {
    map.set(key, doc.createNode([String((seq as YAML.Scalar).value)]));
    seq = map.get(key, true);
    (seq as YAML.YAMLSeq).flow = true;
  }
  if (!YAML.isSeq(seq)) {
    map.set(key, doc.createNode([]));
    seq = map.get(key, true);
    (seq as YAML.YAMLSeq).flow = true;
  }
  (seq as YAML.YAMLSeq).add(doc.createNode(value));
}

function removeFromSeq(map: YAML.YAMLMap, key: string, value: string): boolean {
  const seq = map.get(key, true) as any;
  if (YAML.isScalar(seq)) {
    if (String((seq as YAML.Scalar).value) === value) {
      map.delete(key);
      return true;
    }
    return false;
  }
  if (!YAML.isSeq(seq)) return false;
  const items = (seq as YAML.YAMLSeq).items;
  const before = items.length;
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i] as any;
    if (YAML.isScalar(it) && String(it.value) === value) items.splice(i, 1);
  }
  return items.length !== before;
}

function removeLinks(doc: YAML.Document, match: (a: string, b: string) => boolean): boolean {
  const seq = doc.get("links", true) as any;
  if (!YAML.isSeq(seq)) return false;
  const items = (seq as YAML.YAMLSeq).items;
  const before = items.length;
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i] as any;
    const m = YAML.isScalar(it) ? LINK_RE.exec(String(it.value)) : null;
    if (m && match(m[2]!, m[5]!)) items.splice(i, 1);
  }
  return items.length !== before;
}
