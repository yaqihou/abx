/**
 * Graph tab: a small force simulation over SVG (no library). Projects are
 * pills, sessions are cards around them; conversations are arcs (Live: the
 * last 10 minutes; History: 24 h). Projects can be collapsed into one node.
 * Project relations are edited right here: drag the + handle of a project
 * onto another (or drop a project on another), click an edge to remove it.
 */
import { goTab, hideMenu, messageRow, raise, projectMenu, relationMenu, runEdit, sessionMenu, showMenu, toast, who } from "../common.ts";
import { activity, isSelected, readOnly, savePrefs, select, state } from "../store.ts";
import type { Message, Session, View, ViewModule } from "../types.ts";
import { ago, cssVar, describeOp, esc, forgetHtml, hhmmss, homeTilde, hue, KIND_COLOR, projOf, reduceMotion, setHtml, shortName, STATUS_COLOR, textW, cut } from "../util.ts";

const PARTICLE_MS = 20000, LIVE_MS = 10 * 60 * 1000, FRESH_MS = 90 * 1000;

interface GNode {
  id: string;
  kind: "human" | "project" | "session";
  x: number; y: number; vx: number; vy: number;
  pinned: boolean;
  hw: number; hh: number;
  el?: SVGGElement;
  // project
  name?: string; depth?: number; spec?: any; hue?: number; short?: string; count?: number; chained?: boolean; collapsed?: boolean; busy?: number;
  // session
  s?: Session; l1?: string; l2?: string;
}
interface GEdge {
  a: string; b: string; kind: string; len: number; str: number;
  label?: string; n?: number; fwd?: boolean; back?: boolean; last?: number; tip?: string;
  g?: SVGGElement; el?: SVGPathElement; hit?: SVGPathElement | null;
}

let root: HTMLElement, svgEl: SVGSVGElement, canvasEl: HTMLElement;
let vpEl: SVGGElement, hullsEl: SVGGElement, edgesEl: SVGGElement, partEl: SVGGElement, nodesEl: SVGGElement, tempEl: SVGPathElement;
let F1 = "", F2 = "", FP = "";
const view = { x: 0, y: 0, k: 1 };
const nodes = new Map<string, GNode>();
const posCache = new Map<string, { x: number; y: number; pinned: boolean }>();
let edges: GEdge[] = [], hulls: { p: GNode; members: GNode[]; el?: SVGRectElement }[] = [];
let nodeKey = "", edgeKey = "", alpha = 1, liveMsgs: Message[] = [], maxDepth = 0;
let running = false, autoFit = true;
const openMsgs = new Set<string>();

const collapsed = () => new Set(state.prefs.collapsed);
/** The node an address is drawn as: its session, its collapsed project, or a project-level sender. */
function nid(addr: string): string | null {
  if (nodes.has(addr)) return addr;
  const p = projOf(addr);
  return p && nodes.has("p:" + p) ? "p:" + p : null;
}

function projectDepths(g: View["graph"], names: Set<string>) {
  const depth = new Map<string, number>();
  const d = (p: string, seen = new Set<string>()): number => {
    if (depth.has(p)) return depth.get(p)!;
    if (seen.has(p)) return 0;
    seen.add(p);
    const ups = (g.projects[p]?.upstream ?? []).filter((u) => names.has(u));
    const x = Math.max(-1, ...ups.map((u) => d(u, seen))) + 1;
    depth.set(p, x);
    return x;
  };
  for (const p of names) d(p);
  return depth;
}

function upsertNode(id: string, kind: GNode["kind"], init: { x: number; y: number }): GNode {
  let n = nodes.get(id);
  if (!n) {
    const c = posCache.get(id);
    n = { id, kind, x: c?.x ?? init.x, y: c?.y ?? init.y, vx: 0, vy: 0, pinned: c?.pinned ?? false, hw: 20, hh: 12 };
    nodes.set(id, n);
  }
  return n;
}

interface Conv { from: string; to: string; n: number; req: number; rep: number; not: number; last: number }
function conversations(v: View, log: Message[]): Conv[] {
  const now = Date.now();
  if (state.prefs.mode === "history") return v.traffic.map((t) => ({ from: t.from, to: t.to, n: t.requests + t.replies + t.notices, req: t.requests, rep: t.replies, not: t.notices, last: t.last }));
  const m = new Map<string, Conv>();
  for (const x of log) {
    if (now - x.created_at > LIVE_MS) continue;
    const k = x.from_addr + "\u0000" + x.to_addr;
    const e = m.get(k) ?? { from: x.from_addr, to: x.to_addr, n: 0, req: 0, rep: 0, not: 0, last: 0 };
    e.n++;
    if (x.kind === "request") e.req++; else if (x.kind === "reply") e.rep++; else e.not++;
    e.last = Math.max(e.last, x.created_at);
    m.set(k, e);
  }
  return [...m.values()];
}

function updateGraph(v: View, log: Message[]) {
  const g = v.graph;
  const now = Date.now();
  const convs = conversations(v, log);
  const waits = v.waits ?? [];
  const talking = new Set([...convs.flatMap((c) => [c.from, c.to]), ...waits.flatMap((w) => [w.from, w.to])]);
  const sel = state.selected;
  const shown = (s: Session) => !state.prefs.hideQuiet || talking.has(s.addr) || ["working", "blocked", "starting"].includes(s.status) || isSelected(s);
  const col = collapsed();
  const visible = v.sessions.filter(shown);
  const sessions = visible.filter((s) => !col.has(s.project));

  const names = new Set(Object.keys(g.projects));
  for (const p of Object.values(g.projects)) for (const u of p.upstream) names.add(u);
  for (const l of g.links) { names.add(l.a); names.add(l.b); }
  for (const s of v.sessions) names.add(s.project);
  const depth = projectDepths(g, names);
  const talkingProjects = new Set([...talking].map(projOf));
  const shownProjects = state.prefs.hideQuiet
    ? [...names].filter((p) => visible.some((s) => s.project === p) || talkingProjects.has(p) || (sel?.kind === "project" && sel.name === p))
    : [...names];

  const seen = new Set<string>();
  if (talking.has("human")) {
    seen.add("human");
    const h = upsertNode("human", "human", { x: -400, y: -200 });
    h.hw = textW("you", F1) / 2 + 18; h.hh = 14;
  }
  for (const p of shownProjects) {
    const id = "p:" + p;
    seen.add(id);
    const n = upsertNode(id, "project", { x: ((depth.get(p) ?? 0) - 1) * 300 + (Math.random() - 0.5) * 300, y: (Math.random() - 0.5) * 300 });
    const mine = v.sessions.filter((s) => s.project === p);
    Object.assign(n, { name: p, depth: depth.get(p) ?? 0, spec: g.projects[p] ?? null, hue: hue(p), short: shortName(p), count: mine.length, collapsed: col.has(p) && mine.length > 0, busy: mine.filter((s) => s.status === "working" || s.status === "blocked").length });
    const extra = n.count ? textW(" " + n.count, F2) + 8 : 0;
    n.hw = (textW(n.short!, FP) + extra) / 2 + 14 + (n.collapsed ? 6 : 0);
    n.hh = n.collapsed ? 16 : 13;
  }
  for (const s of sessions) {
    seen.add(s.addr);
    const pn = nodes.get("p:" + s.project);
    const n = upsertNode(s.addr, "session", { x: (pn?.x ?? 0) + (Math.random() - 0.5) * 80, y: (pn?.y ?? 0) + (Math.random() - 0.5) * 80 });
    n.s = s;
    n.l1 = cut(s.title || s.name, 34);
    n.l2 = cut([s.title || !s.pane ? s.name : "", s.harness !== "claude-code" ? s.harness : "", s.role ?? "", s.pane ? "" : "no tmux"].filter(Boolean).join(" · "), 40);
    const w = Math.max(textW(n.l1, F1), n.l2 ? textW(n.l2, F2) : 0);
    n.hw = Math.max(52, w / 2 + 20 + (s.unread ? 10 : 0));
    n.hh = n.l2 ? 20 : 13;
  }
  for (const [id, n] of [...nodes]) if (!seen.has(id)) { posCache.set(id, { x: n.x, y: n.y, pinned: n.pinned }); nodes.delete(id); }

  const E: GEdge[] = [];
  const add = (a: string | null, b: string | null, kind: string, len: number, str: number, extra: Partial<GEdge> = {}) => {
    if (a && b && nodes.has(a) && nodes.has(b) && a !== b) E.push({ a, b, kind, len, str, ...extra });
  };
  for (const s of sessions) add(s.addr, "p:" + s.project, "member", 50 + nodes.get(s.addr)!.hw * 0.5, 0.7);
  for (const p of Object.values(g.projects)) for (const u of p.upstream) add("p:" + u, "p:" + p.name, "dep", 280, 0.06);
  for (const l of g.links) add("p:" + l.a, "p:" + l.b, "link", 260, 0.04);
  const chained = new Set(E.filter((e) => e.kind === "dep").flatMap((e) => [e.a, e.b]));
  for (const n of nodes.values()) if (n.kind === "project") n.chained = chained.has(n.id);
  maxDepth = Math.max(0, ...[...nodes.values()].filter((n) => n.chained).map((n) => n.depth ?? 0));
  for (const t of v.teams) for (const f of t.flows) {
    const a = `${t.project}/${f.from}`, b = `${t.project}/${f.to}`;
    if (nodes.has(a) && nodes.has(b)) add(a, b, "flow", 110, 0.05, { label: f.label });
  }
  for (const s of sessions) if (s.owner && nodes.has(s.owner)) add(s.owner, s.addr, "owner", 140, 0.05);
  const pairs = new Map<string, { x: string; y: string; n: number; fwd: boolean; back: boolean; last: number; lines: string[] }>();
  for (const c of convs) {
    const a = nid(c.from), b = nid(c.to);
    if (!a || !b || a === b) continue;
    const [x, y] = [a, b].sort() as [string, string];
    const e = pairs.get(x + "\u0000" + y) ?? { x, y, n: 0, fwd: false, back: false, last: 0, lines: [] };
    e.n += c.n; e.last = Math.max(e.last, c.last);
    if (a === x) e.fwd = true; else e.back = true;
    e.lines.push(`${c.from} → ${c.to}: ${c.n} (${c.req} req, ${c.rep} rep, ${c.not} notices), last ${hhmmss(c.last)}`);
    pairs.set(x + "\u0000" + y, e);
  }
  for (const e of pairs.values()) add(e.x, e.y, "talk", 190, 0.03, { n: e.n, fwd: e.fwd, back: e.back, last: e.last, tip: e.lines.join("\n") });
  for (const w of waits) add(nid(w.from), nid(w.to), "wait", 190, 0.03, { tip: `${w.from} waits on ${w.to} (blocking request)` });
  edges = E;

  const nk = [...nodes.keys()].sort().join("|");
  const ek = edges.map((e) => e.kind + e.a + ">" + e.b).sort().join("|");
  if (nk !== nodeKey) { nodeKey = nk; alpha = Math.max(alpha, 0.7); }
  else if (ek !== edgeKey) alpha = Math.max(alpha, 0.25);
  edgeKey = ek;
  liveMsgs = log.filter((m) => now - m.created_at < PARTICLE_MS && nid(m.from_addr) && nid(m.to_addr));
  (root.querySelector(".gempty") as HTMLElement).hidden = nodes.size > 0;
  buildDom();
}

function nodeSvg(n: GNode): string {
  if (n.kind === "human") {
    return `<g class="hnode" data-nid="human"><title>you (the human): messages you sent with abx send, or that agents sent you</title>
      <rect class="frame" x="${-n.hw}" y="${-n.hh}" width="${2 * n.hw}" height="${2 * n.hh}" rx="${n.hh}"/>
      <text class="t1" text-anchor="middle" dy="4.5">you</text></g>`;
  }
  if (n.kind === "project") {
    const sel = state.selected?.kind === "project" && state.selected.name === n.name ? " sel" : "";
    const path = n.spec?.path ? homeTilde(n.spec.path) : n.spec ? "" : "not declared";
    const nameW = textW(n.short!, FP);
    const x0 = -n.hw + 14;
    const stack = n.collapsed ? `<rect class="stack" x="${-n.hw + 6}" y="${-n.hh + 6}" width="${2 * n.hw}" height="${2 * n.hh}" rx="${n.hh}" style="stroke:var(--p-mid)"/>` : "";
    const busy = n.collapsed && n.busy ? `<circle cx="${n.hw - 4}" cy="${-n.hh + 3}" r="4.5" style="fill:var(--working)"/>` : "";
    const handle = readOnly() ? "" : `<g class="handle" data-handle="${esc(n.name!)}" transform="translate(${n.hw + 11},0)"><title>drag onto another project to relate them</title><circle r="8"/><text text-anchor="middle" dy="4">+</text></g>`;
    return `<g class="pnode${sel}${n.collapsed ? " collapsed" : ""}" style="--h:${n.hue}" data-nid="${esc(n.id)}" data-proj="${esc(n.name!)}"><title>${esc(`${n.name}\n${path}\n${n.count} live session(s)${n.collapsed ? " (collapsed: double-click to expand)" : ""}\n(right-click for actions)`)}</title>
      ${stack}<rect class="pill" x="${-n.hw}" y="${-n.hh}" width="${2 * n.hw}" height="${2 * n.hh}" rx="${n.hh}" style="fill:var(--p-bg);stroke:var(--p-line)"/>
      <text class="pname" x="${x0}" dy="4.2" style="fill:var(--p-text)">${esc(n.short!)}</text>
      ${n.count ? `<text class="pcount" x="${x0 + nameW + 8}" dy="4" style="fill:var(--p-mid)">${n.count}</text>` : ""}${busy}${handle}</g>`;
  }
  const s = n.s!, col = STATUS_COLOR[s.status] ?? "var(--gone)";
  const sel = isSelected(s) ? " sel" : "";
  const tip = `${s.addr}${s.title ? "\n“" + s.title + "”" : ""}${s.owner ? "\nhelper of " + s.owner : ""}\n${s.harness} · ${s.status}${s.pane ? " · pane " + s.pane : " · not in tmux"}${s.role ? "\nrole: " + s.role : ""}${s.focus ? "\nfocus: " + s.focus : ""}${s.unread ? `\n${s.unread} unread` : ""}\n(right-click for actions)`;
  const x0 = -n.hw, y0 = -n.hh, tx = x0 + 22;
  const y1 = n.l2 ? -2.5 : 4.5;
  return `<g class="snode st-${esc(s.status)}${s.owner ? " helper" : ""}${sel}" data-nid="${esc(n.id)}" data-addr="${esc(s.addr)}"><title>${esc(tip)}</title>
    <rect class="frame" x="${x0}" y="${y0}" width="${2 * n.hw}" height="${2 * n.hh}" rx="7"/>
    <rect x="${x0}" y="${y0}" width="3.5" height="${2 * n.hh}" rx="1.7" style="fill:${col}"/>
    <circle class="halo" cx="${x0 + 12}" cy="${y1 - 4}" r="3.5" style="fill:${col}"/>
    <circle cx="${x0 + 12}" cy="${y1 - 4}" r="3.5" style="fill:${col}"/>
    <text class="t1" x="${tx}" y="${y1}">${esc(n.l1)}</text>
    ${n.l2 ? `<text class="t2" x="${tx}" y="13">${esc(n.l2)}</text>` : ""}
    ${s.unread ? `<g class="unread" transform="translate(${n.hw - 12},${y0 + 10})"><rect x="-8" y="-7" width="16" height="14" rx="7"/><text text-anchor="middle" dy="3.5">${s.unread}</text></g>` : ""}</g>`;
}

function buildDom() {
  setHtml(nodesEl, [...nodes.values()].map(nodeSvg).join(""));
  for (const el of nodesEl.children as unknown as SVGGElement[]) {
    const n = nodes.get(el.dataset.nid!);
    if (n) n.el = el;
  }
  const now = Date.now();
  const ro = readOnly();
  const html = edges.map((e, i) => {
    let style = "", cls = `e-${e.kind}`, marks = "", tip = "";
    if (e.kind === "talk") {
      const w = Math.min(5, 1.4 + Math.log2(e.n!));
      const age = now - e.last!;
      const op = state.prefs.mode === "live" ? Math.max(0.3, 1 - (age / LIVE_MS) * 0.7) : age < 3600e3 ? 0.95 : 0.55;
      style = ` style="stroke-width:${w.toFixed(1)};opacity:${op.toFixed(2)}"`;
      cls += age < FRESH_MS ? " fresh" : state.prefs.mode === "history" && age > 3600e3 ? " old" : "";
      marks = `${e.fwd ? ' marker-end="url(#a-talk)"' : ""}${e.back ? ' marker-start="url(#a-talk)"' : ""}`;
      tip = `${e.tip}\nlast message ${age < 60000 ? "<1m ago" : ago(e.last)}`;
    } else if (e.kind === "dep") { marks = ' marker-end="url(#a-dep)"'; tip = `${e.a.slice(2)} ▶ ${e.b.slice(2)} (upstream ▶ downstream)`; }
    else if (e.kind === "flow") { marks = ' marker-end="url(#a-flow)"'; tip = `${e.a} ${e.label} ${e.b}`; }
    else if (e.kind === "wait") { marks = ' marker-end="url(#a-wait)"'; tip = e.tip!; }
    else if (e.kind === "link") tip = `link ${e.a.slice(2)} ⇄ ${e.b.slice(2)}`;
    else if (e.kind === "owner") tip = `${e.a} started helper ${e.b}`;
    const editable = !ro && (e.kind === "dep" || e.kind === "link");
    const t = tip ? `<title>${esc(tip + (editable ? "\n(click, or drag it away, to remove)" : ""))}</title>` : "";
    return `<g data-edge="${i}">${editable ? `<path class="hit">${t}</path>` : ""}<path class="${cls}"${style}${marks}>${t}</path></g>`;
  }).join("");
  setHtml(edgesEl, html);
  edges.forEach((e, i) => {
    const g = edgesEl.children[i] as SVGGElement;
    e.g = g; e.el = g.lastElementChild as SVGPathElement; e.hit = g.querySelector(".hit");
  });
  hulls = [...nodes.values()].filter((n) => n.kind === "project").map((p) => ({ p, members: [...nodes.values()].filter((n) => n.kind === "session" && n.s!.project === p.name) })).filter((h) => h.members.length);
  setHtml(hullsEl, hulls.map((hl) => `<rect class="hull" rx="14" style="--h:${hl.p.hue};fill:var(--p-wash);stroke:color-mix(in srgb, var(--p-line) 35%, transparent)"/>`).join(""));
  hulls.forEach((hl, i) => (hl.el = hullsEl.children[i] as SVGRectElement));
  applyHighlight();
}

// ---- physics ----
function step() {
  const list = [...nodes.values()];
  const h = canvasEl.clientHeight || 600;
  if (alpha > 0.004) {
    const Q: Record<string, number> = { project: 1100, session: 520, human: 600 };
    for (let i = 0; i < list.length; i++) {
      const a = list[i]!;
      for (let j = i + 1; j < list.length; j++) {
        const b = list[j]!;
        let dx = b.x - a.x, dy = b.y - a.y, d2 = dx * dx + dy * dy;
        if (d2 < 1) { dx = Math.random() - 0.5; dy = Math.random() - 0.5; d2 = 1; }
        if (d2 > 450 * 450) continue;
        const k = (alpha * Math.sqrt(Q[a.kind]! * Q[b.kind]!)) / d2;
        a.vx -= dx * k; a.vy -= dy * k; b.vx += dx * k; b.vy += dy * k;
      }
    }
    for (const e of edges) {
      const a = nodes.get(e.a)!, b = nodes.get(e.b)!;
      const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy) || 1;
      const f = ((d - e.len) / d) * alpha * e.str;
      const wa = e.kind === "member" ? 0.85 : 0.5, wb = 1 - wa;
      a.vx += dx * f * wa; a.vy += dy * f * wa; b.vx -= dx * f * wb; b.vy -= dy * f * wb;
    }
    const aspect = Math.max(1, (canvasEl.clientWidth || 900) / h);
    for (const n of list) {
      if (n.kind === "human") { n.vx += (-(maxDepth / 2) * 300 - 280 - n.x) * 0.05 * alpha; n.vy += (-200 - n.y) * 0.05 * alpha; continue; }
      if (n.kind === "project" && n.chained) n.vx += (((n.depth ?? 0) - maxDepth / 2) * 300 - n.x) * 0.05 * alpha;
      n.vx += -n.x * (0.012 / aspect) * alpha;
      n.vy += -n.y * 0.03 * alpha;
    }
    alpha *= 0.985;
  }
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const a = list[i]!, b = list[j]!;
      const dx = b.x - a.x, dy = b.y - a.y;
      const ox = a.hw + b.hw + 14 - Math.abs(dx), oy = a.hh + b.hh + 12 - Math.abs(dy);
      if (ox <= 0 || oy <= 0) continue;
      if (ox < oy) { const p = (ox / 2) * 0.3 * (dx < 0 ? -1 : 1); a.vx -= p; b.vx += p; }
      else { const p = (oy / 2) * 0.3 * (dy < 0 ? -1 : 1); a.vy -= p; b.vy += p; }
    }
  }
  const boxes = hulls.map((hl) => {
    const pts = [hl.p, ...hl.members];
    return { pts, x0: Math.min(...pts.map((n) => n.x - n.hw)), x1: Math.max(...pts.map((n) => n.x + n.hw)), y0: Math.min(...pts.map((n) => n.y - n.hh)), y1: Math.max(...pts.map((n) => n.y + n.hh)) };
  });
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i]!, b = boxes[j]!;
      const ox = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0) + 34, oy = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0) + 34;
      if (ox <= 0 || oy <= 0) continue;
      const horiz = ox < oy, sgn = horiz ? Math.sign(b.x0 + b.x1 - (a.x0 + a.x1)) || 1 : Math.sign(b.y0 + b.y1 - (a.y0 + a.y1)) || 1;
      const p = Math.min(horiz ? ox : oy, 40) * 0.04 * sgn;
      for (const n of a.pts) if (horiz) n.vx -= p; else n.vy -= p;
      for (const n of b.pts) if (horiz) n.vx += p; else n.vy += p;
    }
  }
  for (const n of list) {
    if (n.pinned) { n.vx = n.vy = 0; continue; }
    n.vx *= 0.6; n.vy *= 0.6;
    n.x += n.vx; n.y += n.vy;
  }
}

const boxReach = (n: GNode, ux: number, uy: number) => Math.min(Math.abs(ux) > 1e-6 ? n.hw / Math.abs(ux) : 1e9, Math.abs(uy) > 1e-6 ? n.hh / Math.abs(uy) : 1e9) + 4;

function edgePath(e: { a: string; b: string; kind: string }) {
  const a = nodes.get(e.a)!, b = nodes.get(e.b)!;
  const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy) || 1;
  const ux = dx / d, uy = dy / d;
  const ra = boxReach(a, ux, uy), rb = boxReach(b, ux, uy);
  const x1 = a.x + ux * ra, y1 = a.y + uy * ra, x2 = b.x - ux * rb, y2 = b.y - uy * rb;
  if (e.kind === "talk" || e.kind === "flow" || e.kind === "owner" || e.kind === "wait") {
    const bend = e.kind === "talk" ? 0.16 : e.kind === "wait" ? -0.16 : 0.12;
    const L = Math.hypot(x2 - x1, y2 - y1);
    const cx = (x1 + x2) / 2 - uy * L * bend, cy = (y1 + y2) / 2 + ux * L * bend;
    return { d: `M${x1.toFixed(1)},${y1.toFixed(1)} Q${cx.toFixed(1)},${cy.toFixed(1)} ${x2.toFixed(1)},${y2.toFixed(1)}`, at: (t: number) => ({ x: (1 - t) ** 2 * x1 + 2 * (1 - t) * t * cx + t * t * x2, y: (1 - t) ** 2 * y1 + 2 * (1 - t) * t * cy + t * t * y2 }) };
  }
  return { d: `M${x1.toFixed(1)},${y1.toFixed(1)} L${x2.toFixed(1)},${y2.toFixed(1)}`, at: (t: number) => ({ x: x1 + (x2 - x1) * t, y: y1 + (y2 - y1) * t }) };
}

function draw() {
  for (const n of nodes.values()) n.el?.setAttribute("transform", `translate(${n.x.toFixed(1)},${n.y.toFixed(1)})`);
  for (const e of edges) {
    if (!e.el) continue;
    const d = edgePath(e).d;
    e.el.setAttribute("d", d);
    e.hit?.setAttribute("d", d);
  }
  for (const hl of hulls) {
    const pts = [hl.p, ...hl.members];
    const x0 = Math.min(...pts.map((n) => n.x - n.hw)) - 14, x1 = Math.max(...pts.map((n) => n.x + n.hw)) + 14;
    const y0 = Math.min(...pts.map((n) => n.y - n.hh)) - 14, y1 = Math.max(...pts.map((n) => n.y + n.hh)) + 14;
    hl.el?.setAttribute("x", x0.toFixed(1)); hl.el?.setAttribute("y", y0.toFixed(1));
    hl.el?.setAttribute("width", (x1 - x0).toFixed(1)); hl.el?.setAttribute("height", (y1 - y0).toFixed(1));
  }
  const now = Date.now();
  const rm = reduceMotion();
  partEl.innerHTML = liveMsgs.map((m) => {
    const a = nid(m.from_addr), b = nid(m.to_addr);
    if (!a || !b || a === b) return "";
    const t = rm ? 0.5 : ((now - m.created_at) % 1600) / 1600;
    const p = edgePath({ a, b, kind: "talk" }).at(t);
    return `<circle r="4.5" cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" style="fill:${KIND_COLOR[m.kind] ?? "var(--note)"}"><title>${esc(m.kind + ": " + m.subject)}</title></circle>`;
  }).join("");
  vpEl.setAttribute("transform", `translate(${view.x},${view.y}) scale(${view.k})`);
}

function fitView() {
  const list = [...nodes.values()];
  if (!list.length) return;
  const w = canvasEl.clientWidth, h = canvasEl.clientHeight;
  const x0 = Math.min(...list.map((n) => n.x - n.hw)) - 40, x1 = Math.max(...list.map((n) => n.x + n.hw)) + 50;
  const y0 = Math.min(...list.map((n) => n.y - n.hh)) - 60, y1 = Math.max(...list.map((n) => n.y + n.hh)) + 50;
  const k = Math.min(1.25, w / (x1 - x0), h / (y1 - y0));
  const tx = w / 2 - ((x0 + x1) / 2) * k, ty = h / 2 - ((y0 + y1) / 2) * k;
  view.k += (k - view.k) * 0.12; view.x += (tx - view.x) * 0.12; view.y += (ty - view.y) * 0.12;
}

let generation = 0;
function frame(gen: number) {
  if (!running || gen !== generation) return;
  step();
  if (autoFit) fitView();
  draw();
  requestAnimationFrame(() => frame(gen));
}

// ---- linked highlighting ----
let hoverNode: string | null = null, hoverMsg: { from: string; to: string } | null = null;
function addrsOf(id: string): Set<string> {
  const n = nodes.get(id);
  if (!n) return new Set();
  if (n.kind === "project") return new Set([n.name!, ...(state.view?.sessions ?? []).filter((s) => s.project === n.name).map((s) => s.addr)]);
  return new Set([n.kind === "human" ? "human" : n.s!.addr]);
}
function applyHighlight() {
  let ids: Set<string> | null = null, eSet: Set<GEdge> | null = null, addrs: Set<string> | null = null;
  if (hoverMsg) {
    ids = new Set([nid(hoverMsg.from), nid(hoverMsg.to)].filter(Boolean) as string[]);
    eSet = new Set(edges.filter((e) => ids!.has(e.a) && ids!.has(e.b) && e.kind !== "member"));
  } else if (hoverNode && nodes.has(hoverNode)) {
    ids = new Set([hoverNode]);
    eSet = new Set();
    for (const e of edges) {
      if (e.a !== hoverNode && e.b !== hoverNode) continue;
      ids.add(e.a); ids.add(e.b); eSet.add(e);
    }
    addrs = addrsOf(hoverNode);
  }
  svgEl.classList.toggle("focusing", !!ids);
  for (const n of nodes.values()) n.el?.classList.toggle("hl", !!ids?.has(n.id));
  for (const e of edges) e.g?.classList.toggle("hl", !!eSet?.has(e));
  for (const el of root.querySelectorAll<HTMLElement>(".glog .msg")) el.classList.toggle("hl", !!addrs && (addrs.has(el.dataset.from!) || addrs.has(el.dataset.to!)));
}

// ---- interaction ----
let drag: any = null;
let lastTap: { id: string | null; at: number } = { id: null, at: 0 };
let dropTarget: GNode | null = null;
const toWorld = (ev: { clientX: number; clientY: number }) => {
  const r = svgEl.getBoundingClientRect();
  return { x: (ev.clientX - r.left - view.x) / view.k, y: (ev.clientY - r.top - view.y) / view.k };
};
function projectAt(p: { x: number; y: number }, except?: GNode | null): GNode | null {
  for (const n of nodes.values()) {
    if (n.kind !== "project" || n === except) continue;
    if (Math.abs(p.x - n.x) <= n.hw + 8 && Math.abs(p.y - n.y) <= n.hh + 10) return n;
  }
  return null;
}
function setDropTarget(n: GNode | null) {
  if (dropTarget === n) return;
  dropTarget?.el?.classList.remove("drop");
  dropTarget = n;
  dropTarget?.el?.classList.add("drop");
}
function removeEdgeMenu(ev: MouseEvent, e: GEdge) {
  const [a, b] = [e.a.slice(2), e.b.slice(2)];
  if (e.kind === "dep") showMenu(ev, `${b} depends on ${a}`, [{ label: `remove: ${shortName(b)} no longer uses ${shortName(a)}`, danger: true, run: () => void runEdit({ kind: "project", change: { op: "undepend", project: b, upstream: a } }) }]);
  else showMenu(ev, `link ${a} ⇄ ${b}`, [{ label: "remove the link", danger: true, run: () => void runEdit({ kind: "project", change: { op: "unlink", a, b } }) }]);
}
function toggleCollapse(name: string, on?: boolean) {
  const set = collapsed();
  if (on ?? !set.has(name)) set.add(name); else set.delete(name);
  state.prefs.collapsed = [...set];
  savePrefs();
  autoFit = true;
  rerender();
}
function rerender() {
  if (state.view) render();
}

function onContextMenu(ev: MouseEvent) {
  ev.preventDefault();
  const el = (ev.target as Element).closest<SVGGElement>("[data-nid]");
  const n = el ? nodes.get(el.dataset.nid!) : null;
  if (!n) return hideMenu();
  const release = { label: "Release (let the layout place it)", run: () => { n.pinned = false; alpha = Math.max(alpha, 0.3); }, disabled: !n.pinned };
  if (n.kind === "session") sessionMenu(ev, n.s!, [release, { label: `Collapse ${shortName(n.s!.project)} into one node`, run: () => toggleCollapse(n.s!.project, true) }]);
  else if (n.kind === "project") projectMenu(ev, n.name!, [
    release,
    n.count ? { label: n.collapsed ? "Expand its sessions" : "Collapse its sessions", run: () => toggleCollapse(n.name!) } : { label: "No live sessions", run: () => {}, disabled: true },
  ]);
  else showMenu(ev, "you (the human)", [release]);
}

function bindPointer() {
  svgEl.addEventListener("contextmenu", onContextMenu);
  svgEl.addEventListener("pointerdown", (ev) => {
    if (ev.button !== 0) return;
    const t = ev.target as Element;
    const handle = t.closest<SVGGElement>("[data-handle]");
    const el = t.closest<SVGGElement>("[data-nid]");
    const edgeEl = !el && t.classList.contains("hit") ? t.closest<SVGGElement>("[data-edge]") : null;
    const node = el ? nodes.get(el.dataset.nid!) ?? null : null;
    drag = { sx: ev.clientX, sy: ev.clientY, moved: false, node, el, vx: view.x, vy: view.y, link: handle ? node : null,
      edge: edgeEl ? edges[Number(edgeEl.dataset.edge)] : null, start: node ? { x: node.x, y: node.y, pinned: node.pinned } : null };
    svgEl.setPointerCapture(ev.pointerId);
  });
  svgEl.addEventListener("pointermove", (ev) => {
    if (!drag) return;
    const dist = Math.hypot(ev.clientX - drag.sx, ev.clientY - drag.sy);
    if (dist > 4) drag.moved = true;
    if (!drag.moved) return;
    autoFit = false;
    const p = toWorld(ev);
    if (drag.link) {
      // drawing a new relation from a project's + handle
      const a = drag.link as GNode;
      tempEl.setAttribute("d", `M${a.x + a.hw + 11},${a.y} L${p.x},${p.y}`);
      tempEl.style.display = "";
      setDropTarget(projectAt(p, a));
    } else if (drag.edge) {
      drag.cut = dist > 50;
      drag.edge.el.classList.toggle("cut", drag.cut);
    } else if (drag.node) {
      drag.node.x = p.x; drag.node.y = p.y; drag.node.pinned = true;
      alpha = Math.max(alpha, 0.25);
      setDropTarget(!readOnly() && drag.node.kind === "project" ? projectAt(p, drag.node) : null);
    } else {
      view.x = drag.vx + ev.clientX - drag.sx; view.y = drag.vy + ev.clientY - drag.sy;
    }
  });
  svgEl.addEventListener("pointerup", (ev) => {
    if (!drag) return;
    const d = drag;
    drag = null;
    tempEl.style.display = "none";
    if (d.link) {
      const target = dropTarget;
      setDropTarget(null);
      if (target) relationMenu(ev, d.link.name, target.name!);
      else if (d.moved) toast("drop the line on another project to relate them");
      return;
    }
    if (d.edge) {
      d.edge.el.classList.remove("cut");
      if (!d.moved || d.cut) removeEdgeMenu(ev, d.edge);
      return;
    }
    if (d.node && dropTarget) {
      const target = dropTarget;
      setDropTarget(null);
      Object.assign(d.node, { x: d.start.x, y: d.start.y, pinned: d.start.pinned });
      relationMenu(ev, d.node.name, target.name!);
      return;
    }
    if (!d.moved) {
      const el = d.el as SVGGElement | null;
      const now = performance.now();
      if (el && lastTap.id === el.dataset.nid && now - lastTap.at < 400) {
        lastTap = { id: null, at: 0 };
        return onDoubleClick(el);
      }
      lastTap = { id: el?.dataset.nid ?? null, at: now };
      const sel = state.selected;
      if (el?.dataset.addr) select(sel?.kind === "session" && sel.addr === el.dataset.addr ? null : { kind: "session", addr: el.dataset.addr });
      else if (el?.dataset.proj) select(sel?.kind === "project" && sel.name === el.dataset.proj ? null : { kind: "project", name: el.dataset.proj });
      else if (!el) select(null);
    }
  });
  function onDoubleClick(el: SVGGElement) {
    const n = nodes.get(el.dataset.nid!);
    if (!n) return;
    if (n.kind === "project" && n.collapsed) return toggleCollapse(n.name!, false);
    n.pinned = false;
    alpha = Math.max(alpha, 0.3);
  }
  svgEl.addEventListener("wheel", (ev) => {
    ev.preventDefault();
    autoFit = false;
    const r = svgEl.getBoundingClientRect(), mx = ev.clientX - r.left, my = ev.clientY - r.top;
    const k = Math.min(3, Math.max(0.2, view.k * Math.exp(-ev.deltaY * 0.0015)));
    view.x = mx - ((mx - view.x) * k) / view.k; view.y = my - ((my - view.y) * k) / view.k; view.k = k;
  }, { passive: false });
  nodesEl.addEventListener("pointerover", (ev) => {
    if (drag?.moved) return;
    const id = (ev.target as Element).closest<SVGGElement>("[data-nid]")?.dataset.nid ?? null;
    if (id !== hoverNode) { hoverNode = id; applyHighlight(); }
  });
  nodesEl.addEventListener("pointerleave", () => { hoverNode = null; applyHighlight(); });
}

function relayout() {
  for (const n of nodes.values()) n.pinned = false;
  posCache.clear();
  autoFit = true;
  alpha = 1;
}
function setMode(mode: "live" | "history") {
  state.prefs.mode = mode;
  savePrefs();
  autoFit = true;
  syncToolbar();
  rerender();
}
function syncToolbar() {
  root.querySelector("[data-mode=live]")!.setAttribute("aria-pressed", String(state.prefs.mode === "live"));
  root.querySelector("[data-mode=history]")!.setAttribute("aria-pressed", String(state.prefs.mode === "history"));
  (root.querySelector(".quiet") as HTMLInputElement).checked = state.prefs.hideQuiet;
}

// ---- side panel ----
function logFilter() {
  const sel = state.selected;
  if (sel?.kind === "session") return { label: sel.addr, test: (m: Message) => m.from_addr === sel.addr || m.to_addr === sel.addr };
  if (sel?.kind === "project") return { label: sel.name, test: (m: Message) => projOf(m.from_addr) === sel.name || projOf(m.to_addr) === sel.name };
  return null;
}
function renderSide(v: View) {
  const f = logFilter();
  const recent = state.log.slice(-200);
  const list = [...(f ? state.log.filter(f.test) : recent)].reverse().slice(0, 200);
  setHtml(root.querySelector(".glogcount")!, f ? `${list.length} in 24 h` : `latest ${list.length}`);
  setHtml(root.querySelector(".glogfilter")!, f ? `<div class="filter">only <b>${esc(f.label)}</b><button data-close title="clear the selection (Esc)">show all</button></div>` : "");
  setHtml(root.querySelector(".glog")!, list.map((m) => messageRow(m, openMsgs.has(m.id))).join("") || `<div class="dim">${f ? "no messages for this selection in 24 h" : "no messages yet"}</div>`);
  const props = v.proposals ?? [];
  setHtml(root.querySelector(".gprops")!, props.length
    ? `<h3 style="color:var(--note)">Waiting for you <span class="n">${props.length}</span></h3>` + props.map((p) => `<div class="ch">${esc(p.from_addr)}: ${esc(describeOp(p.change))}${p.reason ? `<div class="dim">${esc(p.reason)}</div>` : ""}<div class="actions">${!readOnly() ? `<button data-decide="${esc(p.id)}" data-ok="1">approve</button><button class="danger" data-decide="${esc(p.id)}">reject</button>` : `<code>abx project approve ${esc(p.id)}</code>`}</div></div>`).join("")
    : "");
  setHtml(root.querySelector(".gchanges")!, (v.changes ?? []).filter((c) => c.event !== "proposal").slice().reverse().map((c) =>
    `<div class="ch"><span class="mono dim">${hhmmss(c.ts)}</span> ${esc(c.actor)}: ${esc(describeOp(c.detail?.change))}${c.detail?.reason ? ` <span class="dim">(${esc(c.detail.reason)})</span>` : ""}</div>`).join("") || `<div class="dim">none</div>`);
  renderSelection(v);
}

function renderSelection(v: View) {
  let html = "";
  const sel = state.selected;
  const g = v.graph;
  const act = activity();
  if (sel?.kind === "project") {
    const p = sel.name, spec = g.projects[p];
    const ups = spec?.upstream ?? [];
    const downs = Object.values(g.projects).filter((q) => q.upstream.includes(p)).map((q) => q.name);
    const links = g.links.filter((l) => l.a === p || l.b === p).map((l) => (l.a === p ? l.b : l.a));
    const live = v.sessions.filter((s) => s.project === p);
    const list = (label: string, xs: string[]) => xs.length ? `<div class="row"><span class="dim">${label}</span><span>${xs.map((x) => `<b>${esc(shortName(x))}</b>`).join(", ")}</span></div>` : "";
    html = `<h3 style="--h:${hue(p)};color:var(--p-text)">Project</h3><div class="row"><b>${esc(p)}</b><button data-close class="ghost" title="Clear the selection (Esc)" aria-label="Clear the selection">✕</button></div>
      <div class="dim mono">${esc(spec?.path ? homeTilde(spec.path) : "not declared in projects.yaml")}</div>
      <div style="margin-top:6px">${live.map((s) => `<div class="row"><span>${who(s.addr)}</span><span class="dim">${esc(s.status)}</span></div>`).join("") || `<div class="dim">no live sessions</div>`}</div>
      <div style="margin-top:6px">${list("uses", ups)}${list("used by", downs)}${list("linked with", links)}</div>
      <div class="actions"><button data-goto="projects">edit relations</button>${live.length ? `<button data-collapse="${esc(p)}">${collapsed().has(p) ? "expand" : "collapse"}</button>` : ""}</div>`;
  } else if (sel?.kind === "session") {
    const s = v.sessions.find((x) => x.addr === sel.addr);
    if (s) {
      const a = act.get(s.addr);
      const kv = (k: string, val: string) => val ? `<dt>${k}</dt><dd>${val}</dd>` : "";
      html = `<h3 style="color:${STATUS_COLOR[s.status]}">Session · ${esc(s.status)}</h3><div class="row"><b>${esc(s.title || s.name)}</b><button data-close class="ghost" title="Clear the selection (Esc)" aria-label="Clear the selection">✕</button></div>
        <dl class="kv">${kv("address", `<span class="mono">${esc(s.addr)}</span>`)}${kv("harness", esc(s.harness))}${kv("pane", s.pane ? `<span class="mono">${esc(s.pane)}</span>` : "not in tmux")}${kv("role", esc(s.role))}${kv("focus", esc(s.focus))}${kv("helper of", s.owner ? `<span class="mono">${esc(s.owner)}</span>` : "")}${kv("24 h", a ? `${a.sent} sent · ${a.recv} received · last ${ago(a.last)}` : "no messages")}${kv("unread", s.unread ? String(s.unread) : "")}</dl>
        <div class="actions">${!readOnly() && s.pane ? `<button data-raise="${esc(s.addr)}">raise terminal</button>` : ""}<button data-goto="messages">conversations</button><button data-goto="timeline">timeline</button></div>`;
    }
  }
  setHtml(root.querySelector(".gsel")!, html);
}

function render() {
  const v = state.view;
  if (!v) return;
  updateGraph(v, state.log);
  renderSide(v);
}

export const graphView: ViewModule = {
  id: "graph",
  label: "Graph",
  hint: "who works with whom; edit project relations",
  mount(el) {
    root = el;
    el.innerHTML = `<div class="gcanvas"><svg aria-label="Collaboration graph"></svg>
        <div class="gtools toolbar">
          <span class="seg" role="group" aria-label="Which conversations to draw">
            <button data-mode="live" title="conversations of the last 10 minutes and open waits (L)"><span class="dot"></span>Live</button>
            <button data-mode="history" title="everyone who talked in the last 24 hours (H)">24 h history</button>
          </span>
          <label class="tog" title="hide sessions that are idle and have no conversation in this view (Q)"><input type="checkbox" class="quiet"> hide quiet</label>
          <button class="ghost" data-act="collapse" title="collapse every project into one node">collapse all</button>
          <button class="ghost" data-act="expand" title="show every session">expand all</button>
          <button class="ghost" data-act="fit" title="fit the whole graph in the window (F)">fit</button>
          <button class="ghost" data-act="relayout" title="release every node and lay the graph out again (R)">re-layout</button>
        </div>
        <div class="gempty" hidden><div><b>No sessions to show.</b><br>Sessions appear here when a Claude Code or Codex session with ABX installed starts (<code>abx install</code>, then <code>abx doctor</code>).<br>If you hid quiet sessions, press <kbd>Q</kbd> to show them again.</div></div>
        <div class="ghint">click: select · right-click: actions · drag a project's <b>+</b> onto another: relate them · click an arrow: remove · double-click: release / expand · wheel: zoom</div>
      </div>
      <aside class="side">
        <section class="gsel"></section>
        <section class="gprops"></section>
        <section><h3>Messages <span class="n glogcount"></span></h3><div class="glogfilter"></div><div class="glog"></div></section>
        <section><h3>Project-graph changes <span class="n">24 h</span></h3><div class="gchanges"></div></section>
        <section><details class="legend"><summary>Legend</summary>
          <div class="row" style="margin-top:8px"><b>API 3</b> project pill (short name, live sessions); dashed box: its sessions; stacked pill: collapsed</div>
          <div class="row">card: the session's own name (terminal title), then <span class="mono">address · role</span>; dashed border: a helper</div>
          <div class="row">bar and dot: <span style="color:var(--idle)">idle</span> · <span style="color:var(--working)">working</span> · <span style="color:var(--blocked)">blocked</span> (waiting on you) · <span style="color:var(--starting)">starting</span> · <span style="color:var(--gone)">gone</span></div>
          <div class="row"><span class="sw" style="border-color:var(--dep)"></span> upstream ▶ downstream project · dashed: link</div>
          <div class="row"><span class="sw" style="border-color:var(--talk);border-top-style:dashed"></span> sessions that talked (thicker = more)</div>
          <div class="row"><span class="sw" style="border-color:var(--wait);border-top-style:dotted"></span> open blocking request</div>
          <div class="row"><span class="sw" style="border-color:var(--flow)"></span> team flow · dotted: helper started by</div>
          <div class="row">keys: press <kbd>?</kbd> for the list</div>
        </details></section>
      </aside>`;
    canvasEl = el.querySelector(".gcanvas")!;
    svgEl = el.querySelector("svg")!;
    svgEl.innerHTML = `<defs>
      <marker id="a-dep" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0L10,5L0,10z" fill="var(--dep)"/></marker>
      <marker id="a-flow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0,0L10,5L0,10z" fill="var(--flow)"/></marker>
      <marker id="a-talk" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse"><path d="M0,0L10,5L0,10z" fill="var(--talk)"/></marker>
      <marker id="a-wait" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5" markerHeight="5" orient="auto"><path d="M0,0L10,5L0,10z" fill="var(--wait)"/></marker>
      <marker id="a-new" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0L10,5L0,10z" fill="var(--flow)"/></marker>
    </defs><g class="vp"><g class="ghulls"></g><g class="gedges"></g><g class="gparts"></g><g class="gnodes"></g><path class="e-new" marker-end="url(#a-new)" style="display:none"/></g>`;
    vpEl = svgEl.querySelector(".vp")!;
    hullsEl = svgEl.querySelector(".ghulls")!;
    edgesEl = svgEl.querySelector(".gedges")!;
    partEl = svgEl.querySelector(".gparts")!;
    nodesEl = svgEl.querySelector(".gnodes")!;
    tempEl = svgEl.querySelector(".e-new")!;
    const sans = cssVar("--sans"), mono = cssVar("--mono");
    F1 = "600 12.5px " + sans; F2 = "10.5px " + mono; FP = "700 12px " + sans;
    bindPointer();
    el.querySelector(".gtools")!.addEventListener("click", (e) => {
      const b = (e.target as HTMLElement).closest("button");
      if (!b) return;
      if (b.dataset.mode) setMode(b.dataset.mode as "live" | "history");
      else if (b.dataset.act === "relayout") relayout();
      else if (b.dataset.act === "fit") autoFit = true;
      else if (b.dataset.act === "collapse") { state.prefs.collapsed = [...new Set((state.view?.sessions ?? []).map((s) => s.project))]; savePrefs(); autoFit = true; rerender(); }
      else if (b.dataset.act === "expand") { state.prefs.collapsed = []; savePrefs(); autoFit = true; rerender(); }
    });
    el.querySelector(".quiet")!.addEventListener("change", (e) => {
      state.prefs.hideQuiet = (e.target as HTMLInputElement).checked;
      savePrefs();
      autoFit = true;
      rerender();
    });
    const side = el.querySelector(".side")!;
    side.addEventListener("click", (e) => {
      const t = e.target as HTMLElement;
      const b = t.closest("button");
      if (!b) {
        const m = t.closest<HTMLElement>(".msg");
        if (m && !getSelection()?.toString()) {
          m.classList.toggle("open");
          if (m.classList.contains("open")) openMsgs.add(m.dataset.id!); else openMsgs.delete(m.dataset.id!);
          forgetHtml(root.querySelector(".glog")!);
        }
        return;
      }
      if (b.hasAttribute("data-close")) return select(null);
      if (b.dataset.raise) return void raise(b.dataset.raise);
      if (b.dataset.goto) return goTab(b.dataset.goto);
      if (b.dataset.collapse) return toggleCollapse(b.dataset.collapse);
      if (b.dataset.decide) return void runEdit({ kind: "decide", id: b.dataset.decide, approve: !!b.dataset.ok });
    });
    const logEl = el.querySelector(".glog")!;
    logEl.addEventListener("mouseover", (ev) => {
      const m = (ev.target as Element).closest<HTMLElement>(".msg");
      const h = m ? { from: m.dataset.from!, to: m.dataset.to! } : null;
      if (h?.from !== hoverMsg?.from || h?.to !== hoverMsg?.to) { hoverMsg = h; applyHighlight(); }
    });
    logEl.addEventListener("mouseleave", () => { hoverMsg = null; applyHighlight(); });
    syncToolbar();
  },
  render,
  show() {
    syncToolbar();
    autoFit = true;
    running = true;
    const gen = ++generation;
    requestAnimationFrame(() => frame(gen));
  },
  hide() { running = false; },
  key(e) {
    const k = e.key.toLowerCase();
    if (k === "l") setMode("live");
    else if (k === "h") setMode("history");
    else if (k === "q") { state.prefs.hideQuiet = !state.prefs.hideQuiet; savePrefs(); syncToolbar(); autoFit = true; rerender(); }
    else if (k === "r") relayout();
    else if (k === "f") autoFit = true;
    else return false;
    return true;
  },
  shortcuts: [["L", "live: the last 10 minutes"], ["H", "24 h history"], ["Q", "hide quiet sessions"], ["F", "fit the graph in the window"], ["R", "lay the graph out again"]],
};
