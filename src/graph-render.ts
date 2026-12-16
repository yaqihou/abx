import { decide, describeOp, downstreamOf, linksOf, projectNames, splitAddr, upstreamOf, type Graph } from "./graph.ts";
import { describePattern, type Flow, type TeamState } from "./team.ts";
import type { Session, Status } from "./types.ts";

/** Session row as the views get it (see Broker.peers). */
/** Free text inside a DOT "..." label / a Mermaid "..." label. */
const dq = (t: string) => t.replace(/[\\"]/g, (c) => "\\" + c);
const mq = (t: string) => t.replace(/["<>]/g, (c) => ({ '"': "#quot;", "<": "#lt;", ">": "#gt;" })[c]!);

export type ViewSession = Session & { unread?: number; role?: string | null; focus?: string | null; title?: string | null; owner?: string | null; dnd?: boolean; dnd_note?: string | null };

/** Snapshot rendered by every view (GET /graph). */
export interface ViewData {
  graph: Graph;
  file?: string;
  sessions: ViewSession[];
  teams: TeamState[];
  traffic: { from: string; to: string; requests: number; replies: number; notices: number; last: number }[];
  waits: { from: string; to: string; thread: string }[];
  traffic_window_s?: number;
  changes?: { ts: number; event: string; actor: string | null; detail: any }[];
  proposals?: { id: string; from_addr: string; change: any; reason: string | null }[];
}

export interface RenderOpts {
  color?: boolean;
  viewer?: string | null; // address of the session looking (agent view)
  project?: string | null; // only this project's section (plus the dependency tree)
}

const C = {
  reset: "\x1b[0m",
  dim: "\x1b[2m",
  bold: "\x1b[1m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  magenta: "\x1b[35m",
  cyan: "\x1b[36m",
  grey: "\x1b[90m",
};

const STATUS_STYLE: Record<Status, { glyph: string; color: string }> = {
  working: { glyph: "●", color: C.yellow },
  idle: { glyph: "●", color: C.green },
  blocked: { glyph: "●", color: C.red },
  starting: { glyph: "◐", color: C.cyan },
  unknown: { glyph: "◌", color: C.grey },
  gone: { glyph: "○", color: C.grey },
};

function paint(on: boolean, color: string, s: string): string {
  return on ? `${color}${s}${C.reset}` : s;
}

function vlen(s: string): number {
  return [...s.replace(/\x1b\[[0-9;]*m/g, "")].length;
}

function pad(s: string, n: number): string {
  return s + " ".repeat(Math.max(0, n - vlen(s)));
}

function tilde(p: string | null | undefined): string {
  if (!p) return "";
  const home = process.env.HOME;
  return home && p.startsWith(home) ? "~" + p.slice(home.length) : p;
}

/** Every project worth showing: declared, referenced, with sessions or with team state. */
export function allProjects(v: ViewData): string[] {
  const s = new Set<string>(projectNames(v.graph));
  for (const x of v.sessions) s.add(x.project);
  for (const t of v.teams) s.add(t.project);
  return [...s].sort();
}

/** Upstream → downstream tree of the project graph. */
export function renderDependencyTree(g: Graph, extra: string[] = [], color = false): string[] {
  const names = [...new Set([...projectNames(g), ...extra])].sort();
  const connected = new Set<string>();
  for (const p of Object.values(g.projects)) {
    if (p.upstream.length) {
      connected.add(p.name);
      for (const u of p.upstream) connected.add(u);
    }
  }
  const out: string[] = [];
  const desks = names.filter((n) => g.projects[n]?.desk);
  if (desks.length) out.push(`  ${paint(color, C.bold, "desk:")} ${desks.join(", ")} ${paint(color, C.dim, "(talks with every project)")}`);
  const printed = new Set<string>();
  const walk = (n: string, prefix: string, last: boolean, root: boolean, path: string[]) => {
    const branch = root ? "" : last ? "└─▶ " : "├─▶ ";
    const repeat = printed.has(n);
    const cyc = path.includes(n);
    out.push(`  ${prefix}${branch}${paint(color, C.bold, n)}${repeat || cyc ? paint(color, C.dim, cyc ? " (cycle)" : " (see above)") : ""}`);
    if (repeat || cyc) return;
    printed.add(n);
    const kids = downstreamOf(g, n);
    const childPrefix = root ? "" : prefix + (last ? "    " : "│   ");
    kids.forEach((k, i) => walk(k, childPrefix, i === kids.length - 1, false, [...path, n]));
  };
  const roots = names.filter((n) => connected.has(n) && upstreamOf(g, n).length === 0);
  for (const r of roots) walk(r, "", true, true, []);
  // cycles leave nodes without roots
  for (const n of names) if (connected.has(n) && !printed.has(n)) walk(n, "", true, true, []);
  for (const l of g.links) out.push(`  ${l.a} ⇄ ${l.b} ${paint(color, C.dim, "(link)")}`);
  const alone = names.filter((n) => !connected.has(n) && !g.projects[n]?.desk && !g.links.some((l) => l.a === n || l.b === n));
  if (alone.length) out.push(`  ${paint(color, C.dim, "no dependencies:")} ${alone.join(", ")}`);
  if (!names.length) out.push(paint(color, C.dim, "  (no projects yet)"));
  return out;
}

function flowText(f: Flow, color: boolean): string {
  return `${f.from} → ${f.to} ${paint(color, C.dim, `(${f.label}${f.source === "pattern" ? ", pattern" : ""})`)}`;
}

function shortAddr(addr: string, project: string): string {
  const sp = splitAddr(addr);
  return sp.project === project ? sp.name : addr;
}

function trafficText(t: ViewData["traffic"][number], project: string): string {
  const parts: string[] = [];
  if (t.requests) parts.push(`${t.requests} req`);
  if (t.replies) parts.push(`${t.replies} rep`);
  if (t.notices) parts.push(`${t.notices} note`);
  return `${shortAddr(t.from, project)} → ${shortAddr(t.to, project)} ${parts.join(" ")}`;
}

export function renderGraphText(v: ViewData, opts: RenderOpts = {}): string {
  const color = !!opts.color;
  const g = v.graph;
  const out: string[] = [];
  out.push(
    paint(color, C.bold, "ABX graph") +
      paint(color, C.dim, `  cross-project: ${g.cross_project} · ${g.source ? tilde(g.source) : "no projects file yet"}`),
  );
  if (g.errors.length) out.push(paint(color, C.red, `  errors (abxd keeps the previous graph): ${g.errors.join("; ")}`));
  for (const w of g.warnings) out.push(paint(color, C.yellow, `  warning: ${w}`));

  const projects = allProjects(v);
  out.push("", paint(color, C.bold, "Projects") + paint(color, C.dim, "  upstream ─▶ downstream; sessions talk across an edge both ways"));
  out.push(...renderDependencyTree(g, projects, color));

  const shown = opts.project ? projects.filter((p) => p === opts.project) : projects;
  for (const project of shown) {
    const sessions = v.sessions.filter((s) => s.project === project);
    const team = v.teams.find((t) => t.project === project);
    if (!sessions.length && !team?.members.length && !team?.flows.length && !opts.project) continue;
    const spec = g.projects[project];
    const rel = [
      `upstream: ${upstreamOf(g, project).join(", ") || "—"}`,
      `downstream: ${downstreamOf(g, project).join(", ") || "—"}`,
      ...(linksOf(g, project).length ? [`links: ${linksOf(g, project).join(", ")}`] : []),
    ].join(" · ");
    out.push("");
    out.push(
      `${paint(color, C.bold + C.blue, `▌${project}`)}  ${paint(color, C.dim, [tilde(spec?.path), rel].filter(Boolean).join("  "))}`,
    );
    if (team && team.pattern.kind !== "mesh") out.push(`  ${paint(color, C.dim, "pattern:")} ${describePattern(team.pattern)}`);
    const rows = new Map<string, { name: string; s: ViewSession | null; role: string | null; focus: string | null }>();
    for (const s of sessions) rows.set(s.addr, { name: s.name, s, role: s.role ?? null, focus: s.focus ?? null });
    for (const m of team?.members ?? []) {
      const r = rows.get(m.addr);
      if (r) {
        r.role = r.role ?? m.role;
        r.focus = r.focus ?? m.focus;
      } else if (m.role || m.focus) rows.set(m.addr, { name: m.name, s: null, role: m.role, focus: m.focus });
    }
    if (!rows.size) out.push(paint(color, C.dim, "  (no sessions)"));
    for (const [addr, r] of [...rows].sort((a, b) => a[1].name.localeCompare(b[1].name))) {
      const st: Status = r.s?.status ?? "gone";
      const style = STATUS_STYLE[st];
      const you = opts.viewer === addr;
      const cols = [
        "  " + paint(color, style.color, style.glyph),
        pad(paint(color, you ? C.bold : "", r.name + (you ? " (you)" : "")), 18),
        pad(r.s?.harness ?? "-", 12),
        pad(paint(color, style.color, r.s ? st : "not running"), 12),
        pad(r.s?.pane ?? "", 5),
      ];
      const extra: string[] = [];
      if (r.s?.title) extra.push(`"${r.s.title}"`);
      if (r.s?.owner) extra.push(paint(color, C.grey, `helper of ${r.s.owner}`));
      if (r.role) extra.push(paint(color, C.cyan, r.role));
      if (r.s?.dnd) extra.push(paint(color, C.magenta, `do not disturb${r.s.dnd_note ? ` (${r.s.dnd_note})` : ""}`));
      if (r.s?.unread) extra.push(paint(color, C.magenta, `${r.s.unread} unread`));
      if (r.s?.push) extra.push("push");
      if (opts.viewer && !you && r.s) {
        const d = decide(g, opts.viewer, addr);
        if (!d.allowed) extra.push(paint(color, C.grey, "you may not message"));
      }
      out.push(cols.join(" ") + extra.join(" · "));
      if (r.focus) out.push(`      ${paint(color, C.dim, "focus:")} ${r.focus}`);
    }
    if (team?.flows.length) out.push(`  ${paint(color, C.dim, "flows:")}   ${team.flows.map((f) => flowText(f, color)).join(" · ")}`);
    const traffic = v.traffic.filter((t) => splitAddr(t.from).project === project || (t.from === "human" && splitAddr(t.to).project === project));
    if (traffic.length) {
      const hrs = Math.round((v.traffic_window_s ?? 7200) / 3600);
      out.push(`  ${paint(color, C.dim, `traffic (${hrs}h):`)} ${traffic.slice(0, 8).map((t) => trafficText(t, project)).join(" · ")}`);
    }
  }
  if (v.proposals?.length) {
    out.push("", paint(color, C.bold + C.magenta, "Proposals waiting for you") + paint(color, C.dim, "  (abx project approve|reject <id>)"));
    for (const p of v.proposals) out.push(`  ${p.id}  ${p.from_addr}: ${describeOp(p.change)}${p.reason ? paint(color, C.dim, `  (${p.reason})`) : ""}`);
  }
  const changes = (v.changes ?? []).filter((c) => c.event !== "proposal").slice(-5);
  if (changes.length) {
    out.push("", paint(color, C.bold, "Recent project-graph changes"));
    for (const c of changes) {
      const t = new Date(c.ts).toLocaleTimeString([], { hour12: false, hour: "2-digit", minute: "2-digit" });
      out.push(`  ${paint(color, C.dim, t)} ${c.actor ?? "-"}: ${describeOp(c.detail.change)}${c.detail.reason ? paint(color, C.dim, `  (${c.detail.reason})`) : ""}`);
    }
  }
  if (v.waits.length) {
    out.push("", paint(color, C.bold, "Waiting on replies (blocking requests)"));
    for (const w of v.waits) out.push(`  ${w.from} ⇢ ${w.to}  ${paint(color, C.dim, w.thread)}`);
  }
  out.push(
    "",
    color
      ? paint(true, C.dim, "legend: ") +
          paint(true, C.green, "● idle  ") +
          paint(true, C.yellow, "● working  ") +
          paint(true, C.red, "● blocked  ") +
          paint(true, C.grey, "○ gone/not running  ◌ unknown")
      : "legend: ● idle/working/blocked (by colour)  ○ gone or not running  ◌ unknown",
  );
  return out.join("\n");
}

/** Who-may-message-whom matrix over live sessions (row = sender). */
export function renderMatrix(v: ViewData, opts: { color?: boolean } = {}): string {
  const nodes = v.sessions.map((s) => s.addr).sort();
  if (!nodes.length) return "(no sessions)";
  const short = (a: string) => {
    const { name } = splitAddr(a);
    return nodes.filter((x) => splitAddr(x).name === name).length > 1 ? a : name;
  };
  const labels = nodes.map(short);
  const w = Math.max(...labels.map((l) => l.length + String(nodes.length).length + 1), "from \\ to".length);
  const out: string[] = [];
  out.push(pad("from \\ to", w + 2) + labels.map((_, i) => pad(String(i + 1), 3)).join(""));
  nodes.forEach((from, i) => {
    const cells = nodes.map((to) => {
      if (from === to) return pad("·", 3);
      const ok = decide(v.graph, from, to).allowed;
      return pad(ok ? paint(!!opts.color, C.green, "✓") : paint(!!opts.color, C.grey, "✗"), 3);
    });
    out.push(pad(`${i + 1} ${labels[i]}`, w + 2) + cells.join(""));
  });
  return out.join("\n");
}

const DOT_COLOR: Record<string, string> = {
  idle: "palegreen",
  working: "khaki",
  blocked: "salmon",
  starting: "lightcyan",
  unknown: "lightgrey",
  gone: "white",
};

export function renderDot(v: ViewData): string {
  const g = v.graph;
  const id = (a: string) => JSON.stringify(a);
  const anchor = (p: string) => JSON.stringify(`project:${p}`);
  const out = [
    "digraph abx {",
    "  rankdir=LR; compound=true;",
    '  node [shape=box, style="rounded,filled", fontname="Helvetica"];',
  ];
  allProjects(v).forEach((p, i) => {
    out.push(`  subgraph cluster_${i} {`, `    label=${JSON.stringify(p)};`);
    out.push(`    ${anchor(p)} [label=${JSON.stringify(p)}, shape=folder, style=filled, fillcolor=lightsteelblue];`);
    for (const s of v.sessions.filter((x) => x.project === p)) {
      const label = `${s.name}${s.title ? `\\n${dq(s.title)}` : ""}\\n${s.harness} · ${s.status}${s.role ? `\\n(${s.role})` : ""}`;
      out.push(`    ${id(s.addr)} [label="${label}", fillcolor=${DOT_COLOR[s.status] ?? "white"}];`);
    }
    out.push("  }");
  });
  for (const p of Object.values(g.projects)) {
    for (const u of p.upstream) out.push(`  ${anchor(u)} -> ${anchor(p.name)} [penwidth=2, label="upstream of"];`);
  }
  for (const l of g.links) out.push(`  ${anchor(l.a)} -> ${anchor(l.b)} [dir=both, style=dashed, label="link"];`);
  for (const t of v.teams) {
    for (const f of t.flows) out.push(`  ${id(`${t.project}/${f.from}`)} -> ${id(`${t.project}/${f.to}`)} [label=${JSON.stringify(f.label)}, color=steelblue];`);
  }
  out.push("}");
  return out.join("\n");
}

export function renderMermaid(v: ViewData): string {
  const g = v.graph;
  const projects = allProjects(v);
  const pid = new Map(projects.map((p, i) => [p, `p${i}`]));
  const key = new Map(v.sessions.map((s, i) => [s.addr, `s${i}`]));
  const out = ["flowchart LR"];
  for (const p of projects) {
    out.push(`  subgraph ${pid.get(p)}["${p}"]`);
    const ss = v.sessions.filter((s) => s.project === p);
    if (!ss.length) out.push(`    ${pid.get(p)}_empty[" "]:::empty`);
    for (const s of ss) out.push(`    ${key.get(s.addr)}["${s.name}${s.title ? `<br/>${mq(s.title)}` : ""}<br/>${s.harness} · ${s.status}${s.role ? `<br/>(${s.role})` : ""}"]`);
    out.push("  end");
  }
  for (const p of Object.values(g.projects)) {
    for (const u of p.upstream) if (pid.has(u)) out.push(`  ${pid.get(u)} ==>|upstream of| ${pid.get(p.name)}`);
  }
  for (const l of g.links) if (pid.has(l.a) && pid.has(l.b)) out.push(`  ${pid.get(l.a)} <-.->|link| ${pid.get(l.b)}`);
  for (const t of v.teams) {
    for (const f of t.flows) {
      const a = key.get(`${t.project}/${f.from}`);
      const b = key.get(`${t.project}/${f.to}`);
      if (a && b) out.push(`  ${a} -->|${f.label}| ${b}`);
    }
  }
  out.push("  classDef empty fill:none,stroke:none");
  return out.join("\n");
}

/** The context one session sees (abx_peers): its project, its team, and who it can reach. */
export function renderContext(ctx: any): string {
  const me = ctx.me;
  const lines: string[] = [];
  lines.push(`You are ${me.addr}${me.title ? ` ("${me.title}")` : ""}${me.role ? ` (role: ${me.role})` : ""}${me.focus ? `, focus: ${me.focus}` : ""}.`);
  if (me.dnd) lines.push(`You are marked "do not disturb"${me.dnd_note ? ` (${me.dnd_note})` : ""}: other sessions cannot send you requests or notices.`);
  lines.push(
    `Project ${ctx.project.name}${ctx.project.path ? ` (${tilde(ctx.project.path)})` : ""}. ` +
      `Upstream: ${ctx.upstream.join(", ") || "none"}. Downstream: ${ctx.downstream.join(", ") || "none"}.` +
      (ctx.links.length ? ` Linked: ${ctx.links.join(", ")}.` : ""),
  );
  if (ctx.desk) lines.push("This project is a desk: you may message every project, and every project may message you.");
  else if (ctx.desks?.length) lines.push(`Desk${ctx.desks.length > 1 ? "s" : ""} (may message you, and you them): ${ctx.desks.join(", ")}.`);
  const row = (p: any) =>
    `- ${p.addr}${p.title ? ` ("${p.title}")` : ""}${p.owner ? ` | helper of ${p.owner}` : ""} | ${p.harness} | ${p.status}${p.role ? ` | role: ${p.role}` : ""}${p.focus ? ` | focus: ${p.focus}` : ""}${p.unread ? ` | ${p.unread} unread` : ""}${p.where ? ` | where: ${p.where}` : ""}` +
    (p.dnd ? ` | DO NOT DISTURB${p.dnd_note ? ` (${p.dnd_note})` : ""}: its user is working with it; send it nothing new` : "");
  lines.push("", `Your project's sessions (you may message all of them):`);
  lines.push(...(ctx.teammates.length ? ctx.teammates.map(row) : ["- none besides you"]));
  const flows: Flow[] = ctx.team.flows;
  if (ctx.team.pattern.kind !== "mesh") lines.push(`Team pattern: ${describePattern(ctx.team.pattern)}.`);
  const mineOut = flows.filter((f) => f.from === me.name);
  const mineIn = flows.filter((f) => f.to === me.name);
  if (mineOut.length) lines.push(`Your results go to: ${mineOut.map((f) => `${f.to} (${f.label})`).join(", ")}.`);
  if (mineIn.length) lines.push(`You receive from: ${mineIn.map((f) => `${f.from} (${f.label})`).join(", ")}.`);
  const other = flows.filter((f) => f.from !== me.name && f.to !== me.name);
  if (other.length) lines.push(`Other flows: ${other.map((f) => `${f.from} → ${f.to} (${f.label})`).join(", ")}.`);
  lines.push("", "Sessions in other projects you may message:");
  if (ctx.reachable.length) {
    lines.push(...ctx.reachable.map((p: any) => `${row(p)} | ${p.relation === "upstream" ? "upstream project" : p.relation === "downstream" ? "downstream project" : p.relation === "link" ? "linked project" : p.relation === "desk" ? "desk" : "open"}`));
  } else lines.push("- none running");
  if (ctx.unreachable) lines.push(`(${ctx.unreachable} session(s) in unrelated projects are not reachable.)`);
  lines.push("The human is always reachable as \"human\".");
  return lines.join("\n");
}
