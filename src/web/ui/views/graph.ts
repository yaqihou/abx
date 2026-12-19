/**
 * Graph tab: projects, their sessions and who talks to whom, over SVG (no
 * library). Projects are pills, sessions are cards; conversations are arcs
 * (Live: the last 10 minutes; History: a chosen window).
 *
 * Layout. By default the projects stand in layers (layers.ts), one band per
 * layer, upstream first. In a layered layout a project is one tidy block: the
 * pill is its header and its cards are stacked under it. A block is held in a
 * lane of its band and moves freely along it; blocks make room for each other,
 * and a block the user placed stays near that place. "free" is the plain
 * force layout, where cards float around their pill.
 *
 * Desks (projects with `desk: true`, where the human works across projects)
 * stand apart from the layers, in a band of their own across the flow: a row
 * on top when the layers run left to right, a column on the left when they
 * run top to bottom. A desk line joins a desk to each project it exchanged
 * messages with in the history window, so its work shows on the canvas.
 *
 * Also here: the legend (which doubles as the switch for each kind of line),
 * the drawer for projects with no relation, and editing of project relations
 * (drag a project's + onto another, click an arrow).
 */
import { copy, goTab, hideMenu, messageRow, raise, projectMenu, relationMenu, runEdit, sessionMenu, showMenu, toast, who } from "../common.ts";
import { depKey, layerProjects, orderInLayers, type Layering } from "../layers.ts";
import { activity, asksOf, DAY_MS, isSelected, loadTraffic, projectNames, readOnly, savePrefs, select, state } from "../store.ts";
import type { Message, Past, Session, View, ViewModule } from "../types.ts";
import { ago, autoHue, autoShortName, cssVar, describeOp, esc, forgetHtml, hhmmss, homeTilde, hue, KIND_COLOR, projOf, reduceMotion, setHtml, shortName, STATUS_COLOR, syncKeyed, textW, cut } from "../util.ts";

const PARTICLE_MS = 20000, LIVE_MS = 10 * 60 * 1000, FRESH_MS = 90 * 1000;
const SPANS: [number, string, string][] = [[DAY_MS, "24 hours", "24 h"], [2 * DAY_MS, "2 days", "2 d"], [7 * DAY_MS, "1 week", "7 d"], [0, "all time", "all time"]];
const spanLabel = () => SPANS.find((s) => s[0] === state.prefs.span)?.[2] ?? "24 h";

interface GNode {
  id: string;
  kind: "human" | "project" | "session";
  x: number; y: number; vx: number; vy: number;
  pinned: boolean;
  hw: number; hh: number;
  el?: SVGGElement;
  /** Created in this update: it has no place yet. */
  fresh?: boolean;
  // project
  name?: string; desk?: boolean; depth?: number; layer?: number; lane?: number; spec?: any; hue?: number; short?: string; count?: number; chained?: boolean; collapsed?: boolean; busy?: number;
  /** History: past sessions of the window not drawn as cards (more than PAST_CAP). */
  folded?: number;
  /** Layered layouts: where the user put it along its lane. */
  anchor?: number | null;
  // session
  s?: Session; l1?: string; l2?: string;
}
interface GEdge {
  a: string; b: string; kind: string; len: number; str: number;
  label?: string; n?: number; fwd?: boolean; back?: boolean; last?: number; tip?: string;
  /** desk only: someone waits on the other side right now. */
  waiting?: boolean;
  /** dep only: part of a dependency circle; drawn against the flow. */
  cyc?: boolean; against?: boolean;
  /** Not drawn (its kind is hidden); it still shapes the layout, so hiding lines moves nothing. */
  off?: boolean;
  g?: SVGGElement; el?: SVGPathElement; hit?: SVGPathElement | null;
}
/** A project with its session cards. In layered layouts `slots` and `box` (relative to the pill) fix its shape. */
interface Cluster {
  p: GNode; members: GNode[]; el?: SVGRectElement;
  slots: { n: GNode; dx: number; dy: number }[];
  box: { l: number; r: number; t: number; b: number };
}

let root: HTMLElement, svgEl: SVGSVGElement, canvasEl: HTMLElement;
let vpEl: SVGGElement, bandsEl: SVGGElement, underEl: SVGGElement, hullsEl: SVGGElement, edgesEl: SVGGElement, partEl: SVGGElement, nodesEl: SVGGElement, tempEl: SVGPathElement;
let F1 = "", F2 = "", FP = "";
const view = { x: 0, y: 0, k: 1 };
const nodes = new Map<string, GNode>();
const posCache = new Map<string, { x: number; y: number; pinned: boolean }>();
let edges: GEdge[] = [], clusters: Cluster[] = [], hulls: Cluster[] = [];
let nodeKey = "", edgeKey = "", alpha = 1, liveMsgs: Message[] = [], maxDepth = 0;
/** Room kept free when fitting: the toolbar on top, the legend or the drawer tab on the right. */
let running = false, autoFit = true, toolsH = 30, rightInset = 0;
const openMsgs = new Set<string>();

// ---- layers ----
/** One band of the layered layout, along the main axis (x for "lr", y for "td"). */
interface Band { layer: number; lo: number; hi: number; lanes: { lo: number; hi: number }[]; label: string }
const BAND_GAP = 120, LANE_GAP = 56, PER_LANE = 6, BLOCK_GAP = 26, HULL_PAD = 10;
let layering: Layering | null = null, layered = false, bands: Band[] = [];
/** The desk band (layered layouts): its extent on both axes, or null without desks. */
let deskBand: { mainLo: number; mainHi: number; crossLo: number; crossHi: number } | null = null;
const DESK_GAP = 64;
/** Desk projects, and the projects each one exchanged messages with in the window. */
let desks = new Set<string>();
const deskPartners = new Map<string, string[]>();
/** Smoothed depth of each lane ("layer:lane"), and the lane each project keeps. */
const laneExt = new Map<string, number>();
const laneOf = new Map<string, number>();
/** Projects with no relation at all: they wait in the drawer unless the user wants them on the canvas. */
let isolated: string[] = [];
/** Is this isolated project on the canvas because the user took it out of the drawer? */
const takenOut = (p: string) => state.prefs.onCanvas.includes(p);
/** Take an isolated project out of the drawer (it starts at `at`, in graph coordinates), or put it back. */
function takeOut(p: string, on: boolean, at?: { x: number; y: number }) {
  state.prefs.onCanvas = state.prefs.onCanvas.filter((x) => x !== p);
  if (on) state.prefs.onCanvas.push(p);
  savePrefs();
  if (on && at) posCache.set("p:" + p, { x: at.x, y: at.y, pinned: false });
  if (on) select({ kind: "project", name: p });
  alpha = Math.max(alpha, 0.5);
  rerender();
}
const horizontal = () => state.prefs.layout !== "td";
const places = () => state.prefs.places[state.prefs.layout === "td" ? "td" : "lr"];

/** The kinds of line the legend can hide. `sub` kinds are parts of the conversations. */
/** `sw` is the class of the line in the graph, so the legend draws each sample with the graph's own stroke and dashes. */
const LINES: { id: string; label: string; hint: string; sw: string; sub?: boolean }[] = [
  { id: "dep", label: "dependency", hint: "the arrow points from the upstream project to the one that uses it (solid line)", sw: "e-dep" },
  { id: "link", label: "link", hint: "projects that may talk, without a dependency (dashed line)", sw: "e-link" },
  { id: "desk", label: "desk exchange", hint: "a desk and a project it exchanged messages with in the history window (thicker: more messages; running: within 90 s; red: someone waits)", sw: "e-desk" },
  { id: "talk", label: "conversation", hint: "sessions of different projects that talked to each other (thicker: more messages)", sw: "e-talk" },
  { id: "inner", label: "inside a project", hint: "sessions of the same project that talked to each other; in layers drawn beside the project's cards (thicker: more messages)", sw: "e-talk e-inner" },
  { id: "request", label: "requests", hint: "count requests: one session asked another for something", sw: "", sub: true },
  { id: "reply", label: "replies", hint: "count replies: answers to requests", sw: "", sub: true },
  { id: "notify", label: "notices", hint: "count notices: change notices and other one-way messages", sw: "", sub: true },
  { id: "wait", label: "open blocking request", hint: "a session waits on another right now (running dots)", sw: "e-wait" },
  { id: "flow", label: "team flow", hint: "where a role's results go inside a project (solid line)", sw: "e-flow" },
  { id: "owner", label: "helper started by", hint: "a one-off helper and the session that started it (dotted line)", sw: "e-owner" },
];
const hiddenLines = () => new Set(state.prefs.hideLines);
/** A conversation inside one project is an "inner" line, between projects a "talk" line. */
const talkKind = (from: string, to: string) => (projOf(from) && projOf(from) === projOf(to) ? "inner" : "talk");
/** A line between a desk and another project (or you). */
const crossesDesk = (a: string, b: string) => a !== b && (desks.has(a) || desks.has(b));

const collapsed = () => new Set(state.prefs.collapsed);
/** The node an address is drawn as: its session, its collapsed project, or a project-level sender. */
function nid(addr: string): string | null {
  if (nodes.has(addr)) return addr;
  const p = projOf(addr);
  return p && nodes.has("p:" + p) ? "p:" + p : null;
}

function upsertNode(id: string, kind: GNode["kind"], init: { x: number; y: number }): GNode {
  let n = nodes.get(id);
  if (!n) {
    const c = posCache.get(id);
    n = { id, kind, x: c?.x ?? init.x, y: c?.y ?? init.y, vx: 0, vy: 0, pinned: c?.pinned ?? false, hw: 20, hh: 12, fresh: !c };
    nodes.set(id, n);
  }
  return n;
}

/** The history window's traffic and past sessions: the view's 24 h, or the longer window once it is loaded. */
const wideFor = () => (state.prefs.span !== DAY_MS && state.wide?.span === state.prefs.span ? state.wide : null);
const windowTraffic = (v: View) => wideFor()?.traffic ?? v.traffic;
const windowPast = (v: View): Past[] => wideFor()?.past ?? v.past ?? [];
/** Past cards per project; the others of the window are counted on the pill. */
const PAST_CAP = 4;
/** The past sessions drawn now, by their card address (`<project>/#<sid>`). */
let pastShown = new Map<string, Past>();
/** A past conversation as a card: a session that no longer runs, at an address of its own. */
function pastCard(p: Past): Session {
  const handle = p.handle || p.addr.slice(p.addr.indexOf("/") + 1);
  return { addr: `${p.project}/#${p.sid}`, name: handle, project: p.project, harness: p.harness, status: "gone", title: p.title, role: null, focus: null, owner: null, unread: 0, sid: p.sid, handle, tag: p.tag, past: p };
}
/** A pill's count: its live sessions, and "+N" past ones of the window that have no card. */
const countText = (n: { count?: number; folded?: number }) => [n.count || "", n.folded ? `+${n.folded}` : ""].filter(Boolean).join(" ");
/** "CC·4f5a": a session's handle and the tag of its conversation. */
export const handleTag = (s: Session) => (s.tag ? `${s.handle || s.name}·${s.tag}` : s.name);

interface Conv { from: string; to: string; n: number; req: number; rep: number; not: number; last: number }
/**
 * Who talked to whom, counting only the kinds of message that are shown.
 * History counts by conversation: an end is the live session that holds it,
 * its past card, or else its project (a session that ended, folded into it).
 */
function conversations(v: View, log: Message[], hid: Set<string>, end: (addr: string, sid: string | null | undefined) => string): Conv[] {
  const now = Date.now();
  const k = { req: hid.has("request") ? 0 : 1, rep: hid.has("reply") ? 0 : 1, not: hid.has("notify") ? 0 : 1 };
  if (state.prefs.mode === "history") {
    const m = new Map<string, Conv>();
    for (const t of windowTraffic(v)) {
      const from = end(t.from, t.from_sid), to = end(t.to, t.to_sid);
      const key = from + "\u0000" + to;
      const e = m.get(key) ?? { from, to, n: 0, req: 0, rep: 0, not: 0, last: 0 };
      e.n += t.requests * k.req + t.replies * k.rep + t.notices * k.not;
      e.req += t.requests; e.rep += t.replies; e.not += t.notices;
      e.last = Math.max(e.last, t.last);
      m.set(key, e);
    }
    return [...m.values()].filter((c) => c.n > 0);
  }
  const m = new Map<string, Conv>();
  for (const x of log) {
    if (now - x.created_at > LIVE_MS || hid.has(x.kind)) continue;
    const key = x.from_addr + "\u0000" + x.to_addr;
    const e = m.get(key) ?? { from: x.from_addr, to: x.to_addr, n: 0, req: 0, rep: 0, not: 0, last: 0 };
    e.n++;
    if (x.kind === "request") e.req++; else if (x.kind === "reply") e.rep++; else e.not++;
    e.last = Math.max(e.last, x.created_at);
    m.set(key, e);
  }
  return [...m.values()];
}

interface DeskLine { desk: string; other: string; n: number; req: number; rep: number; not: number; last: number; out: number; in: number }
/** What each desk exchanged with each project in the history window (in Live too: a desk line is its standing work). */
function deskLines(v: View, hid: Set<string>): DeskLine[] {
  if (!desks.size) return [];
  const traffic = windowTraffic(v);
  const k = { req: hid.has("request") ? 0 : 1, rep: hid.has("reply") ? 0 : 1, not: hid.has("notify") ? 0 : 1 };
  const m = new Map<string, DeskLine>();
  for (const t of traffic) {
    const a = projOf(t.from), b = projOf(t.to);
    if (!a || !b || a === b || t.from === "human" || t.to === "human") continue;
    const n = t.requests * k.req + t.replies * k.rep + t.notices * k.not;
    if (!n) continue;
    // a line per desk end: desk to desk counts for both
    for (const [desk, other, out] of [[a, b, true], [b, a, false]] as const) {
      if (!desks.has(desk) || (desks.has(other) && desk > other)) continue;
      const key = desk + "\u0000" + other;
      const e = m.get(key) ?? { desk, other, n: 0, req: 0, rep: 0, not: 0, last: 0, out: 0, in: 0 };
      e.n += n; e.req += t.requests; e.rep += t.replies; e.not += t.notices; e.last = Math.max(e.last, t.last);
      if (out) e.out += n; else e.in += n;
      m.set(key, e);
    }
  }
  return [...m.values()];
}

/**
 * Lanes for the layered layout. A crowded layer is split into lanes of about
 * PER_LANE projects; a project keeps its lane while it can (and the one the
 * user chose), so the picture stays put when sessions come and go. Returns
 * each project's rank in its lane, in the order that keeps related projects close.
 */
function assignLanes(L: Layering, shown: string[], deps: (readonly [string, string])[], links: (readonly [string, string])[]): Map<string, number> {
  const order = orderInLayers(L, deps, links);
  const rows = new Map<number, string[]>();
  for (const p of shown) { const l = L.layer.get(p) ?? L.count; rows.set(l, [...(rows.get(l) ?? []), p]); }
  const rank = new Map<string, number>();
  const saved = places();
  for (const row of rows.values()) {
    row.sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0) || a.localeCompare(b));
    const lanes = Math.ceil(row.length / PER_LANE), cap = Math.ceil(row.length / lanes) + 1;
    const fill: string[][] = Array.from({ length: lanes }, () => []);
    const rest: string[] = [];
    for (const p of row) {
      const had = saved[p]?.lane ?? laneOf.get(p);
      if (had !== undefined && had < lanes && (saved[p] || fill[had]!.length < cap)) fill[had]!.push(p); else rest.push(p);
    }
    for (const p of rest) fill.reduce((a, b) => (b.length < a.length ? b : a)).push(p);
    fill.forEach((lane, k) => lane.forEach((p, i) => { laneOf.set(p, k); rank.set(p, i); }));
  }
  return rank;
}

/** Layered layouts: the pill is the header of a block, its cards are stacked under it (two columns when there are many). */
function arrange(c: Cluster) {
  const p = c.p;
  const cols = c.members.length > 6 ? 2 : 1, per = Math.ceil(c.members.length / cols) || 1;
  c.slots = [];
  let x = -p.hw + 8, right = p.hw + 24, bottom = p.hh;
  for (let k = 0; k < cols; k++) {
    const col = c.members.slice(k * per, (k + 1) * per);
    if (!col.length) break;
    const hw = Math.max(...col.map((n) => n.hw));
    let y = p.hh + 9;
    for (const n of col) {
      n.hw = hw;
      c.slots.push({ n, dx: x + hw, dy: y + n.hh });
      y += 2 * n.hh + 7;
    }
    bottom = Math.max(bottom, y - 7);
    right = Math.max(right, x + 2 * hw);
    x += 2 * hw + 10;
  }
  c.box = { l: -p.hw - HULL_PAD, r: right + HULL_PAD, t: -p.hh - HULL_PAD, b: bottom + HULL_PAD };
}

/** A starting place for the blocks that have none: stacked along their lane in order, centred. */
function placeBlocks(rank: Map<string, number>, all: boolean) {
  const H = horizontal();
  const lanes = new Map<string, Cluster[]>();
  for (const c of clusters) {
    if (c.p.desk) continue;
    const key = c.p.layer + ":" + c.p.lane;
    lanes.set(key, [...(lanes.get(key) ?? []), c]);
  }
  const layers = [...new Set(clusters.map((c) => c.p.layer ?? 0))].sort((a, b) => a - b);
  for (const list of lanes.values()) {
    list.sort((a, b) => (rank.get(a.p.name!) ?? 0) - (rank.get(b.p.name!) ?? 0));
    const ext = (c: Cluster) => (H ? c.box.b - c.box.t : c.box.r - c.box.l);
    const todo = all ? list : list.filter((c) => c.p.fresh);
    if (!todo.length) continue;
    const settled = list.filter((c) => !todo.includes(c));
    let at = settled.length
      ? Math.max(...settled.map((c) => (H ? c.p.y + c.box.b : c.p.x + c.box.r))) + BLOCK_GAP
      : -(todo.reduce((s, c) => s + ext(c), 0) + BLOCK_GAP * (todo.length - 1)) / 2;
    for (const c of todo) {
      const p = c.p;
      const r = bands.find((b) => b.layer === p.layer)?.lanes[p.lane ?? 0];
      const main = r ? r.lo - (H ? c.box.l : c.box.t) : (layers.indexOf(p.layer ?? 0) - (layers.length - 1) / 2) * 460 + (p.lane ?? 0) * 300;
      const cross = p.anchor ?? at - (H ? c.box.t : c.box.l);
      if (H) { p.x = main; p.y = cross; } else { p.x = cross; p.y = main; }
      p.vx = p.vy = 0;
      for (const s of c.slots) { s.n.x = p.x + s.dx; s.n.y = p.y + s.dy; s.n.vx = s.n.vy = 0; }
      at += ext(c) + BLOCK_GAP;
    }
  }
}

function updateGraph(v: View, log: Message[]) {
  const g = v.graph;
  const now = Date.now();
  const hid = hiddenLines();
  // History: past sessions of the window, up to PAST_CAP cards a project (the latest); the rest are counted on its pill
  const pastBySid = new Map<string, string>();
  const foldedPast = new Map<string, number>();
  pastShown = new Map();
  if (state.prefs.mode === "history" && state.prefs.showPast) {
    const byProject = new Map<string, Past[]>();
    for (const p of windowPast(v)) byProject.set(p.project, [...(byProject.get(p.project) ?? []), p]);
    for (const [proj, list] of byProject) {
      list.sort((a, b) => (b.last ?? b.last_seen) - (a.last ?? a.last_seen));
      for (const p of list.slice(0, PAST_CAP)) {
        const card = pastCard(p);
        pastShown.set(card.addr, p);
        pastBySid.set(p.sid, card.addr);
      }
      if (list.length > PAST_CAP) foldedPast.set(proj, list.length - PAST_CAP);
    }
  }
  const liveBySid = new Map(v.sessions.flatMap((s) => (s.sid ? [[s.sid, s.addr] as const] : [])));
  // an end of a conversation: the live session that holds it, its past card, else its project
  const end = (addr: string, sid: string | null | undefined) => (!sid ? addr : liveBySid.get(sid) ?? pastBySid.get(sid) ?? (projOf(addr) || addr));
  const convs = conversations(v, log, hid, end);
  const waits = hid.has("wait") ? [] : v.waits ?? [];
  const talking = new Set([...convs.flatMap((c) => [c.from, c.to]), ...waits.flatMap((w) => [w.from, w.to])]);
  const sel = state.selected;
  const col = collapsed();

  const names = new Set(Object.keys(g.projects));
  for (const p of Object.values(g.projects)) for (const u of p.upstream) names.add(u);
  for (const l of g.links) { names.add(l.a); names.add(l.b); }
  for (const s of v.sessions) names.add(s.project);
  for (const p of pastShown.values()) names.add(p.project);
  for (const p of foldedPast.keys()) names.add(p);
  desks = new Set(Object.values(g.projects).filter((p) => p.desk).map((p) => p.name));
  const deskTog = root.querySelector<HTMLElement>(".gdesk-tog");
  if (deskTog) deskTog.hidden = !desks.size;
  // desks stand outside the layers: their own relations do not place anything
  const deps = Object.values(g.projects).flatMap((p) => p.upstream.map((u) => [u, p.name] as const));
  const links = g.links.map((l) => [l.a, l.b] as const);
  const outside = (pair: readonly [string, string]) => !desks.has(pair[0]) && !desks.has(pair[1]);
  const L = (layering = layerProjects([...names].filter((p) => !desks.has(p)), deps.filter(outside), links.filter(outside)));
  const dl = deskLines(v, hid);
  deskPartners.clear();
  for (const d of dl) {
    deskPartners.set(d.desk, [...(deskPartners.get(d.desk) ?? []), d.other]);
    if (desks.has(d.other)) deskPartners.set(d.other, [...(deskPartners.get(d.other) ?? []), d.desk]);
  }
  // a project a desk works with is on the canvas, not in the drawer
  const related = new Set([...deps.flat(), ...links.flat(), ...dl.map((d) => d.other)]);
  isolated = [...names].filter((p) => !related.has(p) && !desks.has(p)).sort((a, b) => shortName(a).localeCompare(shortName(b)));
  const shelved = new Set(state.prefs.shelf ? isolated.filter((p) => !takenOut(p)) : []);

  const shown = (s: Session) => !shelved.has(s.project) && (!state.prefs.hideQuiet || talking.has(s.addr) || ["working", "blocked", "starting"].includes(s.status) || isSelected(s));
  const visible = [...v.sessions, ...[...pastShown.values()].map(pastCard)].filter(shown);
  const sessions = visible.filter((s) => !col.has(s.project));
  const talkingProjects = new Set([...talking].map(projOf));
  const shownProjects = [...names].filter((p) => !shelved.has(p)
    && (!state.prefs.hideQuiet || visible.some((s) => s.project === p) || talkingProjects.has(p) || (sel?.kind === "project" && sel.name === p)));

  const wasLayered = layered;
  layered = state.prefs.layout !== "free" && L.count > 0;
  if (layered !== wasLayered) alpha = Math.max(alpha, 0.7);
  const rank = assignLanes(L, shownProjects.filter((p) => !desks.has(p)), deps.filter(outside), links.filter(outside));
  const saved = places();

  const seen = new Set<string>();
  if (talking.has("human")) {
    seen.add("human");
    const h = upsertNode("human", "human", { x: -400, y: -200 });
    h.hw = textW("you", F1) / 2 + 18; h.hh = 14;
  }
  for (const p of shownProjects) {
    const id = "p:" + p;
    seen.add(id);
    const n = upsertNode(id, "project", { x: ((L.layer.get(p) ?? 0) - 1) * 300 + (Math.random() - 0.5) * 300, y: (Math.random() - 0.5) * 300 });
    const mine = v.sessions.filter((s) => s.project === p);
    const desk = desks.has(p);
    Object.assign(n, { name: p, desk, depth: desk || L.loose.has(p) ? 0 : L.layer.get(p) ?? 0, layer: desk ? -1 : L.layer.get(p) ?? L.count, lane: desk ? 0 : laneOf.get(p) ?? 0, anchor: desk ? null : saved[p]?.at ?? null,
      spec: g.projects[p] ?? null, hue: hue(p), short: cut(shortName(p), 24), count: mine.length, collapsed: col.has(p) && mine.length > 0, busy: mine.filter((s) => s.status === "working" || s.status === "blocked").length,
      folded: foldedPast.get(p) ?? 0 });
    const ct = countText(n);
    const extra = ct ? textW(" " + ct, F2) + (n.count ? 22 : 8) : 0;
    n.hw = (textW(n.short!, FP) + extra) / 2 + 14 + (n.collapsed ? 4 : 0);
    n.hh = n.collapsed ? 15 : 13;
  }
  for (const s of sessions) {
    seen.add(s.addr);
    const pn = nodes.get("p:" + s.project);
    const n = upsertNode(s.addr, "session", { x: (pn?.x ?? 0) + (Math.random() - 0.5) * 80, y: (pn?.y ?? 0) + (Math.random() - 0.5) * 80 });
    n.s = s;
    n.l1 = cut(s.title || handleTag(s), 34);
    n.l2 = s.past
      ? cut([handleTag(s), s.past.ended_at ? `ended ${ago(s.past.ended_at)}` : "address taken over"].join(" · "), 40)
      : cut([s.title || !s.pane ? handleTag(s) : "", s.harness !== "claude-code" ? s.harness : "", s.dnd ? "do not disturb" : "", s.role ?? "", s.pane ? "" : "no tmux"].filter(Boolean).join(" · "), 40);
    const w = Math.max(textW(n.l1, F1), n.l2 ? textW(n.l2, F2) : 0);
    n.hw = Math.max(56, w / 2 + 26 + (s.unread ? 10 : 0));
    n.hh = n.l2 ? 21 : 14;
  }
  for (const [id, n] of [...nodes]) if (!seen.has(id)) { posCache.set(id, { x: n.x, y: n.y, pinned: n.pinned }); nodes.delete(id); }

  const byProject = new Map<string, GNode[]>();
  for (const n of nodes.values()) if (n.kind === "session") byProject.set(n.s!.project, [...(byProject.get(n.s!.project) ?? []), n]);
  clusters = [...nodes.values()].filter((n) => n.kind === "project").map((p) => ({
    p, members: (byProject.get(p.name!) ?? []).sort((a, b) => a.s!.name.localeCompare(b.s!.name, undefined, { numeric: true })), slots: [], box: { l: -p.hw, r: p.hw, t: -p.hh, b: p.hh },
  }));
  hulls = clusters.filter((h) => h.members.length);
  if (layered) {
    for (const c of clusters) arrange(c);
    placeBlocks(rank, !wasLayered);
    for (const c of clusters) for (const s of c.slots) if (s.n.fresh) { s.n.x = c.p.x + s.dx; s.n.y = c.p.y + s.dy; }
  }
  for (const n of nodes.values()) n.fresh = false;

  const E: GEdge[] = [];
  // "desk lines" off: no line from a desk to anyone outside it; the lines stay in the layout, so nothing moves
  const deskOff = state.prefs.hideDesk && desks.size > 0;
  const nodeProj = (id: string) => (id.startsWith("p:") ? id.slice(2) : nodes.get(id)?.s?.project ?? projOf(id));
  const add = (a: string | null, b: string | null, kind: string, len: number, str: number, extra: Partial<GEdge> = {}) => {
    if (!a || !b || !nodes.has(a) || !nodes.has(b) || a === b) return;
    const off = hid.has(kind) || (deskOff && (kind === "desk" || ((kind === "talk" || kind === "wait") && crossesDesk(nodeProj(a), nodeProj(b)))));
    E.push({ a, b, kind, len, str, off, ...extra });
  };
  if (!layered) for (const s of sessions) add(s.addr, "p:" + s.project, "member", 50 + nodes.get(s.addr)!.hw * 0.5, 0.7);
  for (const [u, d] of deps) add("p:" + u, "p:" + d, "dep", 280, 0.06, { cyc: L.cyclic.has(depKey(u, d)), against: L.back.has(depKey(u, d)) });
  for (const l of g.links) add("p:" + l.a, "p:" + l.b, "link", 260, 0.04);
  for (const d of dl) {
    const waiting = waits.some((w) => (projOf(w.from) === d.desk && projOf(w.to) === d.other) || (projOf(w.from) === d.other && projOf(w.to) === d.desk));
    const tip = `desk ${d.desk} ⇄ ${d.other}: ${d.n} message(s) (${d.out} from the desk, ${d.in} to it; ${d.req} req, ${d.rep} rep, ${d.not} notices)${waiting ? "\nsomeone waits on the other side right now" : ""}`;
    add("p:" + d.desk, "p:" + d.other, "desk", 260, 0.03, { n: d.n, last: d.last, tip, waiting });
  }
  const chained = new Set(deps.flatMap(([u, d]) => ["p:" + u, "p:" + d]));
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
  for (const e of pairs.values()) add(e.x, e.y, nodeProj(e.x) === nodeProj(e.y) ? "inner" : "talk", 190, 0.03, { n: e.n, fwd: e.fwd, back: e.back, last: e.last, tip: e.lines.join("\n") });
  for (const w of waits) add(nid(w.from), nid(w.to), "wait", 190, 0.03, { tip: `${w.from} waits on ${w.to} (blocking request)` });
  edges = E;

  const nk = [...nodes.keys()].sort().join("|");
  const ek = edges.map((e) => e.kind + e.a + ">" + e.b).sort().join("|");
  if (nk !== nodeKey) { nodeKey = nk; alpha = Math.max(alpha, 0.7); }
  else if (ek !== edgeKey) alpha = Math.max(alpha, 0.25);
  edgeKey = ek;
  liveMsgs = log.filter((m) => now - m.created_at < PARTICLE_MS && !hid.has(m.kind) && !hid.has(talkKind(m.from_addr, m.to_addr)) && nid(m.from_addr) && nid(m.to_addr)
    && !(deskOff && crossesDesk(projOf(m.from_addr), projOf(m.to_addr))));
  (root.querySelector(".gempty") as HTMLElement).hidden = nodes.size > 0;
  syncCycles();
  renderDrawer(v);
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
    const stack = n.collapsed ? `<rect class="stack" x="${-n.hw + 5}" y="${-n.hh + 5}" width="${2 * n.hw}" height="${2 * n.hh}" rx="${n.hh}" style="stroke:var(--p-mid)"/>` : "";
    const busy = n.collapsed && n.busy ? `<circle class="busy halo" cx="${n.hw - 3}" cy="${-n.hh + 3}" r="4.5" style="fill:var(--working)"/><circle cx="${n.hw - 3}" cy="${-n.hh + 3}" r="4.5" style="fill:var(--working)"/>` : "";
    const handle = readOnly() ? "" : `<g class="handle" data-handle="${esc(n.name!)}" transform="translate(${n.hw + 12},0)"><title>drag onto another project to relate them</title><circle r="8"/><text text-anchor="middle" dy="4">+</text></g>`;
    // the fold: one click hides or shows the project's sessions
    const ct = countText(n);
    const cx = x0 + nameW + 10 + textW(ct, F2) + 9;
    const fold = n.count ? `<g class="fold" data-fold="${esc(n.name!)}"><title>${n.collapsed ? "show its sessions" : "fold its sessions into the project"}</title><circle cx="${cx}" r="7.5"/><path d="${n.collapsed ? `M${cx - 1.5},-3.2l3.2,3.2l-3.2,3.2` : `M${cx - 3.2},-1.5l3.2,3.2l3.2,-3.2`}"/></g>` : "";
    return `<g class="pnode${sel}${n.desk ? " desk" : ""}${n.collapsed ? " collapsed" : ""}${n.anchor != null ? " placed" : ""}" style="--h:${n.hue}" data-nid="${esc(n.id)}" data-proj="${esc(n.name!)}"><title>${esc(`${n.name}${n.desk ? " (desk: talks with every project)" : ""}\n${path}\n${n.count} live session(s)${n.collapsed ? " (folded)" : ""}${n.folded ? `\n${n.folded} more past session(s) in this window, not drawn` : ""}\n(right-click for actions)`)}</title>
      ${stack}<rect class="pill" x="${-n.hw}" y="${-n.hh}" width="${2 * n.hw}" height="${2 * n.hh}" rx="${n.hh}" style="fill:var(--p-bg);stroke:var(--p-line)"/><rect class="sheen" x="${-n.hw}" y="${-n.hh}" width="${2 * n.hw}" height="${2 * n.hh}" rx="${n.hh}"/>
      <text class="pname" x="${x0}" dy="4.2" style="fill:var(--p-text)">${esc(n.short!)}</text>
      ${ct ? `<text class="pcount" x="${x0 + nameW + 8}" dy="4" style="fill:var(--p-mid)">${n.count ? n.count : ""}${n.folded ? `<tspan class="pfolded">${n.count ? " " : ""}+${n.folded}</tspan>` : ""}</text>` : ""}${fold}${busy}${handle}</g>`;
  }
  const s = n.s!, col = STATUS_COLOR[s.status] ?? "var(--gone)";
  const sel = isSelected(s) ? " sel" : "";
  const p = s.past;
  const tip = p ? `${handleTag(s)}: past session${s.title ? "\n“" + s.title + "”" : ""}\nlast address ${p.addr}\n${p.harness} · from ${new Date(p.first_seen).toLocaleString()}\n${p.ended_at ? "ended " + ago(p.ended_at) : "its address is held by another session now"}\n${p.sent} sent · ${p.recv} received in this window${p.prev_sid ? "\ncontinues an earlier conversation" : ""}\n(right-click for actions)` : `${state.view?.looking === s.addr ? "your terminal is here\n" : ""}${s.addr}${s.title ? "\n“" + s.title + "”" : ""}${s.owner ? "\nhelper of " + s.owner : ""}\n${s.harness} · ${s.status}${s.pane ? " · pane " + s.pane : " · not in tmux"}${s.dnd ? "\ndo not disturb" + (s.dnd_note ? ": " + s.dnd_note : "") : ""}${s.role ? "\nrole: " + s.role : ""}${s.focus ? "\nfocus: " + s.focus : ""}${s.unread ? `\n${s.unread} unread` : ""}\n(right-click for actions)`;
  const x0 = -n.hw, y0 = -n.hh, tx = x0 + 29;
  const y1 = n.l2 ? -2.5 : 4.5, dx = x0 + 17, dy = y1 - 4;
  const box = `x="${x0}" y="${y0}" width="${2 * n.hw}" height="${2 * n.hh}" rx="9"`;
  const working = s.status === "working", starting = s.status === "starting";
  const here = state.view?.looking === s.addr;
  // it needs the user: a ring that beckons and a speech bubble with the count (a click opens the To do tab)
  const asks = p ? [] : asksOf(s.addr);
  const blockingAsk = asks.some((a) => a.blocking);
  const askTip = asks.length ? `\n\nneeds you (${asks.length}):\n${asks.slice(0, 4).map((a) => `• ${a.blocking ? "[blocking] " : ""}${a.title}`).join("\n")}${asks.length > 4 ? "\n…" : ""}\n(click the bubble: To do tab)` : "";
  return `<g class="snode st-${esc(s.status)}${p ? " past" : ""}${s.owner ? " helper" : ""}${s.dnd ? " dnd" : ""}${here ? " looking" : ""}${asks.length ? " asking" : ""}${blockingAsk ? " asking-blk" : ""}${sel}" data-nid="${esc(n.id)}" data-addr="${esc(s.addr)}" style="--c:${col}"><title>${esc(tip + askTip)}</title>
    ${asks.length ? `<rect class="askring" pathLength="100" x="${x0 - 3}" y="${y0 - 3}" width="${2 * n.hw + 6}" height="${2 * n.hh + 6}" rx="11"/>` : ""}
    ${working || s.status === "blocked" ? `<rect class="aura" ${box}/>` : ""}
    <rect class="frame" ${box}/><rect class="sheen" ${box}/>
    ${working ? `<rect class="glint tail" pathLength="100" ${box}/><rect class="glint" pathLength="100" ${box}/>` : ""}
    <rect class="bar" x="${x0 + 5}" y="${y0 + 6}" width="3" height="${2 * n.hh - 12}" rx="1.5"/>
    <circle class="halo" cx="${dx}" cy="${dy}" r="3.5"/>
    <circle class="dot" cx="${dx}" cy="${dy}" r="3.5"/>
    ${working || starting ? `<circle class="spin" pathLength="100" cx="${dx}" cy="${dy}" r="6.4"/>` : ""}
    <text class="t1" x="${tx}" y="${y1}">${esc(n.l1)}</text>
    ${n.l2 ? `<text class="t2" x="${tx}" y="13">${esc(n.l2)}</text>` : ""}
    ${s.unread ? `<g class="unread" transform="translate(${n.hw - 12},${y0 + 10})"><rect x="-8" y="-7" width="16" height="14" rx="7"/><text text-anchor="middle" dy="3.5">${s.unread}</text></g>` : ""}
    ${here ? `<g class="here" transform="translate(${x0 + 22},${y0})"><rect x="-14" y="-7" width="28" height="13" rx="6.5"/><text text-anchor="middle" dy="3.3">you</text></g>` : ""}
    ${asks.length ? `<g class="askbub" data-askgo="${esc(s.addr)}" transform="translate(${n.hw - (s.unread ? 30 : 8)},${y0 - 6})"><g class="bob"><path d="M-10,-8.5h20a3.5,3.5 0 0 1 3.5,3.5v8a3.5,3.5 0 0 1-3.5,3.5h-12l-4,4.5v-4.5h-4a3.5,3.5 0 0 1-3.5-3.5v-8a3.5,3.5 0 0 1 3.5-3.5z"/><text text-anchor="middle" dy="3.4">?${asks.length > 1 ? asks.length : ""}</text></g></g>` : ""}</g>`;
}

function buildDom() {
  const els = syncKeyed(nodesEl, [...nodes.values()].map((n) => ({ key: n.id, html: nodeSvg(n) })));
  for (const n of nodes.values()) n.el = els.get(n.id);
  const now = Date.now();
  const ro = readOnly();
  const history = state.prefs.mode === "history";
  const under: string[] = [], over: string[] = [];
  edges.forEach((e, i) => {
    let style = "", cls = `e-${e.kind}`, marks = "", tip = "";
    if (e.kind === "talk" || e.kind === "inner") {
      // talk inside a project is worth seeing but not the main story: thinner and lighter
      const inner = e.kind === "inner";
      const w = inner ? Math.min(2.2, 0.9 + Math.log2(e.n!) * 0.4) : Math.min(5, 1.4 + Math.log2(e.n!));
      const age = now - e.last!;
      const op = (!history ? Math.max(0.3, 1 - (age / LIVE_MS) * 0.7) : age < 3600e3 ? 0.95 : 0.55) * (inner ? 0.75 : 1);
      style = ` style="stroke-width:${w.toFixed(1)};opacity:${op.toFixed(2)}"`;
      cls += age < FRESH_MS ? " fresh" : history && age > 3600e3 ? " old" : "";
      const mk = e.kind === "inner" ? "a-inner" : "a-talk";
      if (e.kind === "inner") cls = "e-talk e-inner";
      marks = `${e.fwd ? ` marker-end="url(#${mk})"` : ""}${e.back ? ` marker-start="url(#${mk})"` : ""}`;
      tip = `${e.tip}\nlast message ${age < 60000 ? "<1m ago" : ago(e.last)}${history ? `\n(${spanLabel()})` : ""}`;
    } else if (e.kind === "dep") {
      marks = ` marker-end="url(#a-${e.cyc ? "cyc" : "dep"})"`;
      tip = `${e.a.slice(2)} ▶ ${e.b.slice(2)} (upstream ▶ downstream: ${shortName(e.b.slice(2))} uses ${shortName(e.a.slice(2))})`;
      if (e.cyc) { cls += " cyc"; tip += `\n⚠ part of a dependency circle: these projects depend on each other.\nIf one of them only notifies the other, make this a link.`; }
    }
    else if (e.kind === "flow") { marks = ' marker-end="url(#a-flow)"'; tip = `${e.a} ${e.label} ${e.b}`; }
    else if (e.kind === "wait") { marks = ' marker-end="url(#a-wait)"'; tip = e.tip!; }
    else if (e.kind === "link") tip = `link ${e.a.slice(2)} ⇄ ${e.b.slice(2)}`;
    else if (e.kind === "desk") {
      const age = now - e.last!;
      style = ` style="stroke-width:${Math.min(5, 1.3 + Math.log2(e.n!) * 0.8).toFixed(1)}"`;
      cls += (age < FRESH_MS ? " fresh" : age > 3600e3 ? " old" : "") + (e.waiting ? " waiting" : "");
      tip = `${e.tip}\nlast message ${age < 60000 ? "<1m ago" : ago(e.last)} (window: ${spanLabel()})`;
    }
    else if (e.kind === "owner") tip = `${e.a} started helper ${e.b}`;
    const editable = !ro && (e.kind === "dep" || e.kind === "link");
    const t = tip ? `<title>${esc(tip + (editable ? "\n(click to change, or drag it away to remove)" : ""))}</title>` : "";
    const html = `<g data-edge="${i}"${e.off ? ' style="display:none"' : ""}>${editable ? `<path class="hit">${t}</path>` : ""}<path class="${cls}"${style}${marks}>${t}</path></g>`;
    // in layers the project relations run behind the project blocks
    (layered && (e.kind === "dep" || e.kind === "link" || e.kind === "desk") ? under : over).push(html);
  });
  setHtml(underEl, under.join(""));
  setHtml(edgesEl, over.join(""));
  for (const g of [...underEl.children, ...edgesEl.children] as SVGGElement[]) {
    const e = edges[Number(g.dataset.edge)];
    if (!e) continue;
    e.g = g; e.el = g.lastElementChild as SVGPathElement; e.hit = g.querySelector(".hit");
  }
  setHtml(hullsEl, hulls.map((hl) => `<rect class="hull${layered ? " block" : ""}${hl.p.desk ? " desk" : ""}" rx="15" style="--h:${hl.p.hue}"/>`).join(""));
  hulls.forEach((hl, i) => (hl.el = hullsEl.children[i] as SVGRectElement));
  svgEl.classList.toggle("layered", layered);
  applyHighlight();
}

// ---- physics: free layout ----
function stepFree() {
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
      if (n.kind === "project" && n.desk) n.vy += (-360 - n.y) * 0.05 * alpha;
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
  const boxes = hulls.map((c) => ({ pts: [c.p, ...c.members], ...hullBox(c) }));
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

/** The outline of a project and its cards, in world coordinates. */
function hullBox(c: Cluster): { x0: number; x1: number; y0: number; y1: number } {
  if (layered) return { x0: c.p.x + c.box.l, x1: c.p.x + c.box.r, y0: c.p.y + c.box.t, y1: c.p.y + c.box.b };
  const pts = [c.p, ...c.members];
  return { x0: Math.min(...pts.map((n) => n.x - n.hw)) - 14, x1: Math.max(...pts.map((n) => n.x + n.hw)) + 14, y0: Math.min(...pts.map((n) => n.y - n.hh)) - 14, y1: Math.max(...pts.map((n) => n.y + n.hh)) + 14 };
}

function bandLabel(layer: number): string {
  const L = layering!;
  if (layer >= L.count) return "no dependencies";
  return `layer ${layer + 1}${layer === 0 ? " · upstream" : layer === L.count - 1 ? " · downstream" : ""}`;
}

// ---- physics: layered layouts ----
/**
 * Each layer owns a band along the main axis, split into lanes when it is
 * crowded; a lane is as deep as its largest block. A block lines up at the
 * start of its lane. Along the lane it is free: blocks drift to the middle,
 * line up with the projects they relate to, and push each other apart; a
 * block the user placed is drawn back to that place and gives way less
 * (its "resistance"). Only the pills are simulated: cards follow their slots.
 */
function stepLayered() {
  const H = horizontal();
  const mainLo = (c: Cluster) => (H ? c.box.l : c.box.t), mainExt = (c: Cluster) => (H ? c.box.r - c.box.l : c.box.b - c.box.t);
  const crossLo = (c: Cluster) => (H ? c.box.t : c.box.l), crossHi = (c: Cluster) => (H ? c.box.b : c.box.r);
  const rows = new Map<number, Cluster[][]>();
  for (const c of clusters) {
    if (c.p.desk) continue;
    const row = rows.get(c.p.layer ?? 0) ?? rows.set(c.p.layer ?? 0, []).get(c.p.layer ?? 0)!;
    (row[c.p.lane ?? 0] ??= []).push(c);
  }
  const out: Band[] = [];
  let at = 0;
  for (const l of [...rows.keys()].sort((a, b) => a - b)) {
    const lanes: Band["lanes"] = [];
    const start = at, row = rows.get(l)!;
    for (let k = 0; k < row.length; k++) {
      const want = Math.max(H ? 150 : 60, ...(row[k] ?? []).map(mainExt));
      const had = laneExt.get(l + ":" + k);
      const ext = had === undefined ? want : had + (want - had) * 0.15;
      laneExt.set(l + ":" + k, ext);
      lanes.push({ lo: at, hi: at + ext });
      at += ext + LANE_GAP;
    }
    at -= LANE_GAP;
    out.push({ layer: l, lo: start, hi: at, lanes, label: bandLabel(l) });
    at += BAND_GAP;
  }
  const shift = -(at - BAND_GAP) / 2;
  for (const b of out) { b.lo += shift; b.hi += shift; for (const r of b.lanes) { r.lo += shift; r.hi += shift; } }
  bands = out;

  const live = alpha > 0.004;
  if (live) {
    // relations line projects up across the bands
    for (const e of edges) {
      if (e.kind !== "dep" && e.kind !== "link") continue;
      const a = nodes.get(e.a)!, b = nodes.get(e.b)!;
      const f = (H ? b.y - a.y : b.x - a.x) * alpha * (e.kind === "dep" ? 0.008 : 0.004);
      if (H) { a.vy += f; b.vy -= f; } else { a.vx += f; b.vx -= f; }
    }
    alpha *= 0.985;
  }
  for (const band of out) {
    rows.get(band.layer)!.forEach((lane, k) => {
      const r = band.lanes[k]!;
      // the lane drifts to the middle as a whole, so centring never squeezes its blocks together
      let lo = Infinity, hi = -Infinity;
      for (const c of lane ?? []) { const at = H ? c.p.y : c.p.x; lo = Math.min(lo, at + crossLo(c)); hi = Math.max(hi, at + crossHi(c)); }
      const drift = live && lo <= hi ? -((lo + hi) / 2) * 0.03 * alpha : 0;
      for (const c of lane ?? []) {
        const p = c.p;
        if (p.pinned) continue;
        const main = r.lo - mainLo(c);
        if (H) p.vx += (main - p.x) * 0.2; else p.vy += (main - p.y) * 0.2;
        const cross = H ? p.y : p.x;
        let f = drift;
        if (p.anchor != null) f += (p.anchor - cross) * 0.1;
        if (H) p.vy += f; else p.vx += f;
      }
      const list = lane ?? [];
      for (let i = 0; i < list.length; i++) {
        for (let j = i + 1; j < list.length; j++) {
          const a = list[i]!, b = list[j]!;
          const ca = H ? a.p.y : a.p.x, cb = H ? b.p.y : b.p.x;
          const ov = Math.min(ca + crossHi(a), cb + crossHi(b)) - Math.max(ca + crossLo(a), cb + crossLo(b)) + BLOCK_GAP;
          if (ov <= 0) continue;
          const dir = Math.sign(cb + (crossLo(b) + crossHi(b)) / 2 - ca - (crossLo(a) + crossHi(a)) / 2) || (a.p.name! < b.p.name! ? 1 : -1);
          // a placed block gives way less; a block being dragged not at all
          const wa = a.p.pinned ? 0 : a.p.anchor != null ? 0.25 : 1, wb = b.p.pinned ? 0 : b.p.anchor != null ? 0.25 : 1;
          if (!wa && !wb) continue;
          const push = Math.min(ov, 160) * 0.4 * dir;
          const da = (-push * wa) / (wa + wb), db = (push * wb) / (wa + wb);
          if (H) { a.p.vy += da; b.p.vy += db; } else { a.p.vx += da; b.p.vx += db; }
        }
      }
    });
  }
  placeDesks(H, out);
  const you = nodes.get("human");
  if (you && !you.pinned && deskBand) {
    // you sit at your desks, before the first of them
    const main = deskBand.mainLo - 30 - (H ? you.hw : you.hh), cross = deskBand.crossLo + (H ? you.hh : you.hw);
    if (H) { you.vx += (main - you.x) * 0.08; you.vy += (cross - you.y) * 0.08; } else { you.vy += (main - you.y) * 0.08; you.vx += (cross - you.x) * 0.08; }
  }
  else if (you && !you.pinned && out.length) {
    // you stand before the first layer
    const main = out[0]!.lo - 120;
    if (H) { you.vx += (main - you.x) * 0.08; you.vy += -you.y * 0.02; } else { you.vy += (main - you.y) * 0.08; you.vx += -you.x * 0.02; }
  }
  for (const n of nodes.values()) {
    if (n.kind === "session") continue;
    if (n.pinned) { n.vx = n.vy = 0; continue; }
    n.vx *= 0.6; n.vy *= 0.6;
    n.x += n.vx; n.y += n.vy;
  }
  for (const c of clusters) for (const s of c.slots) {
    s.n.x += (c.p.x + s.dx - s.n.x) * 0.35;
    s.n.y += (c.p.y + s.dy - s.n.y) * 0.35;
  }
}

/**
 * Desks, in layered layouts: side by side along the flow, centred, in a band
 * before the layers on the cross axis (a row on top for layers →, a column on
 * the left for layers ↓). Their headers line up; the layers never move for them.
 */
function placeDesks(H: boolean, out: Band[]) {
  const list = clusters.filter((c) => c.p.desk).sort((a, b) => a.p.name!.localeCompare(b.p.name!));
  if (!list.length) { deskBand = null; return; }
  const mainLo = (c: Cluster) => (H ? c.box.l : c.box.t), mainHi = (c: Cluster) => (H ? c.box.r : c.box.b);
  const crossLo = (c: Cluster) => (H ? c.box.t : c.box.l), crossHi = (c: Cluster) => (H ? c.box.b : c.box.r);
  // the near edge of the layers, their band labels included (see drawBands)
  let c0 = Infinity;
  for (const c of clusters) if (!c.p.desk) { const b = hullBox(c); c0 = Math.min(c0, H ? b.y0 : b.x0); }
  if (!Number.isFinite(c0)) c0 = 0;
  if (out.length) c0 -= H ? 54 : 30;
  const gap = BLOCK_GAP * 2;
  const total = list.reduce((sum, c) => sum + mainHi(c) - mainLo(c), 0) + gap * (list.length - 1);
  const deep = Math.max(...list.map((c) => crossHi(c) - crossLo(c)));
  const end = c0 - DESK_GAP, top = end - deep;
  let at = -total / 2;
  for (const c of list) {
    const p = c.p;
    const main = at - mainLo(c), cross = top - crossLo(c);
    if (!p.pinned) {
      if (H) { p.vx += (main - p.x) * 0.2; p.vy += (cross - p.y) * 0.2; } else { p.vy += (main - p.y) * 0.2; p.vx += (cross - p.x) * 0.2; }
    }
    at += mainHi(c) - mainLo(c) + gap;
  }
  deskBand = { mainLo: -total / 2, mainHi: total / 2, crossLo: top, crossHi: end };
}

function step() {
  if (layered) stepLayered();
  else { bands = []; deskBand = null; stepFree(); }
}

const boxReach = (hw: number, hh: number, ux: number, uy: number) => Math.min(Math.abs(ux) > 1e-6 ? hw / Math.abs(ux) : 1e9, Math.abs(uy) > 1e-6 ? hh / Math.abs(uy) : 1e9) + 4;
const clusterOf = (id: string) => clusters.find((c) => c.p.id === id);
const f1 = (x: number) => x.toFixed(1);

/** A cubic curve: its path and a point along it. */
function cubic(x1: number, y1: number, c1: number[], c2: number[], x2: number, y2: number) {
  const [ax, ay] = c1 as [number, number], [bx, by] = c2 as [number, number];
  const at = (t: number) => {
    const u = 1 - t;
    return { x: u * u * u * x1 + 3 * u * u * t * ax + 3 * u * t * t * bx + t * t * t * x2, y: u * u * u * y1 + 3 * u * u * t * ay + 3 * u * t * t * by + t * t * t * y2 };
  };
  return { d: `M${f1(x1)},${f1(y1)} C${f1(ax)},${f1(ay)} ${f1(bx)},${f1(by)} ${f1(x2)},${f1(y2)}`, at };
}

function edgePath(e: { a: string; b: string; kind: string; against?: boolean }) {
  const a = nodes.get(e.a)!, b = nodes.get(e.b)!;
  const straight = (x1: number, y1: number, x2: number, y2: number) => ({ d: `M${f1(x1)},${f1(y1)} L${f1(x2)},${f1(y2)}`, at: (t: number) => ({ x: x1 + (x2 - x1) * t, y: y1 + (y2 - y1) * t }) });
  if (layered && e.kind === "dep") {
    // a tree-like curve: out of the far side of the upstream block, into the near side of the downstream one.
    // An arrow against the flow (in a dependency circle) takes the short way back instead of looping round.
    const H = horizontal(), ca = clusterOf(e.a), cb = clusterOf(e.b), s = e.against ? -1 : 1;
    const out = (c: Cluster | undefined, n: GNode, far: boolean) => (H ? (far ? c?.box.r ?? n.hw : c?.box.l ?? -n.hw) : far ? c?.box.b ?? n.hh : c?.box.t ?? -n.hh);
    const o1 = out(ca, a, !e.against) + s, o2 = out(cb, b, !!e.against) - 5 * s;
    // against the flow the two arrows of a circle would lie on each other: this one leaves a little lower
    const off = e.against ? 12 : 0;
    const x1 = H ? a.x + o1 : a.x + off, y1 = H ? a.y + off : a.y + o1;
    const x2 = H ? b.x + o2 : b.x + off, y2 = H ? b.y + off : b.y + o2;
    const k = Math.max(50, Math.abs(H ? x2 - x1 : y2 - y1) * 0.5) * s;
    const c1 = H ? [x1 + k, y1] : [x1, y1 + k], c2 = H ? [x2 - k, y2] : [x2, y2 - k];
    return cubic(x1, y1, c1, c2, x2, y2);
  }
  if (layered && e.kind === "desk" && !(b.desk && a.desk)) {
    // out of the desk band: from the desk's side that faces the layers into the near side of the project
    const H = horizontal(), ca = clusterOf(e.a), cb = clusterOf(e.b);
    const mid = (c: Cluster | undefined, n: GNode, h: boolean) => (h ? n.x + ((c?.box.l ?? 0) + (c?.box.r ?? 0)) / 2 : n.y + ((c?.box.t ?? 0) + (c?.box.b ?? 0)) / 2);
    const x1 = H ? mid(ca, a, true) : a.x + (ca?.box.r ?? a.hw), y1 = H ? a.y + (ca?.box.b ?? a.hh) : mid(ca, a, false);
    const x2 = H ? mid(cb, b, true) : b.x + (cb?.box.l ?? -b.hw) - 3, y2 = H ? b.y + (cb?.box.t ?? -b.hh) - 3 : mid(cb, b, false);
    const k = Math.max(60, Math.abs(H ? y2 - y1 : x2 - x1) * 0.5);
    const c1 = H ? [x1, y1 + k] : [x1 + k, y1], c2 = H ? [x2, y2 - k] : [x2 - k, y2];
    return cubic(x1, y1, c1, c2, x2, y2);
  }
  if (layered && (e.kind === "link" || e.kind === "desk")) {
    // between the two blocks, edge to edge
    const ca = clusterOf(e.a), cb = clusterOf(e.b);
    const ax = a.x + ((ca?.box.l ?? 0) + (ca?.box.r ?? 0)) / 2, ay = a.y + ((ca?.box.t ?? 0) + (ca?.box.b ?? 0)) / 2;
    const bx = b.x + ((cb?.box.l ?? 0) + (cb?.box.r ?? 0)) / 2, by = b.y + ((cb?.box.t ?? 0) + (cb?.box.b ?? 0)) / 2;
    const d = Math.hypot(bx - ax, by - ay) || 1, ux = (bx - ax) / d, uy = (by - ay) / d;
    const ra = boxReach(ca ? (ca.box.r - ca.box.l) / 2 : a.hw, ca ? (ca.box.b - ca.box.t) / 2 : a.hh, ux, uy) - 2;
    const rb = boxReach(cb ? (cb.box.r - cb.box.l) / 2 : b.hw, cb ? (cb.box.b - cb.box.t) / 2 : b.hh, ux, uy) - 2;
    return straight(ax + ux * ra, ay + uy * ra, bx - ux * rb, by - uy * rb);
  }
  if (layered && a.kind === "session" && b.kind === "session" && a.s!.project === b.s!.project && Math.abs(a.x - b.x) < 1) {
    // two cards of one stack: a bracket beside the stack, so the line does not cross the cards between them.
    // Conversations go on the right, waits and team flows on the left.
    const side = e.kind === "talk" || e.kind === "inner" ? 1 : -1;
    const x = a.x + side * (a.hw + 1), k = side * Math.min(70, 18 + Math.abs(b.y - a.y) * 0.22);
    const y1 = a.y + (b.y > a.y ? 4 : -4), y2 = b.y + (b.y > a.y ? -4 : 4);
    return cubic(x, y1, [x + k, y1], [x + k, y2], x + side * 4, y2);
  }
  const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy) || 1;
  const ux = dx / d, uy = dy / d;
  const ra = boxReach(a.hw, a.hh, ux, uy), rb = boxReach(b.hw, b.hh, ux, uy);
  const x1 = a.x + ux * ra, y1 = a.y + uy * ra, x2 = b.x - ux * rb, y2 = b.y - uy * rb;
  if (e.kind === "talk" || e.kind === "flow" || e.kind === "owner" || e.kind === "wait") {
    const bend = e.kind === "talk" ? 0.16 : e.kind === "wait" ? -0.16 : 0.12;
    const len = Math.hypot(x2 - x1, y2 - y1);
    const cx = (x1 + x2) / 2 - uy * len * bend, cy = (y1 + y2) / 2 + ux * len * bend;
    return { d: `M${f1(x1)},${f1(y1)} Q${f1(cx)},${f1(cy)} ${f1(x2)},${f1(y2)}`, at: (t: number) => ({ x: (1 - t) ** 2 * x1 + 2 * (1 - t) * t * cx + t * t * x2, y: (1 - t) ** 2 * y1 + 2 * (1 - t) * t * cy + t * t * y2 }) };
  }
  return straight(x1, y1, x2, y2);
}

function draw() {
  for (const n of nodes.values()) n.el?.setAttribute("transform", `translate(${f1(n.x)},${f1(n.y)})`);
  for (const e of edges) {
    if (!e.el || e.off) continue;
    const d = edgePath(e).d;
    e.el.setAttribute("d", d);
    e.hit?.setAttribute("d", d);
  }
  for (const hl of hulls) {
    const b = hullBox(hl);
    hl.el?.setAttribute("x", f1(b.x0)); hl.el?.setAttribute("y", f1(b.y0));
    hl.el?.setAttribute("width", f1(b.x1 - b.x0)); hl.el?.setAttribute("height", f1(b.y1 - b.y0));
  }
  drawBands();
  drawMessages();
  vpEl.setAttribute("transform", `translate(${view.x},${view.y}) scale(${view.k})`);
  const cell = 26 * view.k * (view.k < 0.55 ? 2 : 1);
  canvasEl.style.setProperty("--gs", cell.toFixed(2) + "px");
  canvasEl.style.setProperty("--gx", (view.x % cell).toFixed(1) + "px");
  canvasEl.style.setProperty("--gy", (view.y % cell).toFixed(1) + "px");
}

/** Messages of the last seconds travel their arc as a dot with a tail, and ring where they arrive. */
function drawMessages() {
  const now = Date.now();
  const rm = reduceMotion();
  let html = "";
  for (const m of liveMsgs) {
    const a = nid(m.from_addr), b = nid(m.to_addr);
    if (!a || !b || a === b) continue;
    const col = KIND_COLOR[m.kind] ?? "var(--note)";
    // the conversation line is drawn from the smaller id to the larger: a message the other way rides it backwards,
    // not a mirrored arc of its own
    const flip = a > b;
    const kind = talkKind(m.from_addr, m.to_addr);
    const drawn = flip ? edgePath({ a: b, b: a, kind }) : edgePath({ a, b, kind });
    const path = { at: (t: number) => drawn.at(flip ? 1 - t : t) };
    const age = now - m.created_at;
    // quick at first, then a slow reminder until the message is 20 s old
    const period = age < 6000 ? 1500 : 3000;
    const t = rm ? 0.5 : (age % period) / period;
    const title = `<title>${esc(m.kind + ": " + m.subject)}</title>`;
    if (!rm) {
      for (let i = 3; i >= 1; i--) {
        const q = path.at(Math.max(0, t - i * 0.035));
        html += `<circle r="${(4.6 - i * 0.9).toFixed(1)}" cx="${f1(q.x)}" cy="${f1(q.y)}" style="fill:${col};opacity:${(0.5 - i * 0.13).toFixed(2)}"/>`;
      }
      if (t > 0.8) {
        const end = path.at(1), u = (t - 0.8) / 0.2;
        html += `<circle class="ring" r="${(5 + u * 14).toFixed(1)}" cx="${f1(end.x)}" cy="${f1(end.y)}" style="stroke:${col};opacity:${(0.8 * (1 - u)).toFixed(2)}"/>`;
      }
    }
    const p = path.at(t);
    html += `<circle r="9" cx="${f1(p.x)}" cy="${f1(p.y)}" style="fill:${col};opacity:.22"/><circle class="core" r="4.6" cx="${f1(p.x)}" cy="${f1(p.y)}" style="fill:${col};--c:${col}">${title}</circle>`;
  }
  if (html || partEl.firstChild) partEl.innerHTML = html;
}

function drawBands() {
  const H = horizontal();
  const desk = layered ? deskBand : null;
  setHtml(bandsEl, bands.map((b, i) => `<g class="band${i % 2 ? " odd" : ""}"><rect rx="18"/><text>${esc(b.label)}</text></g>`).join("")
    + (desk ? `<g class="band desk"><title>desks talk with every project; a line joins a desk to each project it exchanged messages with (${spanLabel()})</title><rect rx="18"/><text>${desks.size > 1 ? "desks" : "desk"}</text></g>` : ""));
  if (desk) {
    // the desk band runs the whole length of the layers
    const el = bandsEl.lastElementChild!, r = el.children[1]!, t = el.lastElementChild as SVGTextElement;
    const m0 = Math.min(desk.mainLo, bands[0]?.lo ?? desk.mainLo) - 26, m1 = Math.max(desk.mainHi, bands[bands.length - 1]?.hi ?? desk.mainHi) + 26;
    const k0 = desk.crossLo - (H ? 34 : 30), k1 = desk.crossHi + 18;
    const box = H ? [m0, k0, m1 - m0, k1 - k0] : [k0, m0, k1 - k0, m1 - m0];
    r.setAttribute("x", f1(box[0]!)); r.setAttribute("y", f1(box[1]!));
    r.setAttribute("width", f1(Math.max(0, box[2]!))); r.setAttribute("height", f1(Math.max(0, box[3]!)));
    const fs = Math.min(26, 11 / Math.max(view.k, 0.2));
    t.style.fontSize = fs.toFixed(1) + "px";
    if (H) { t.removeAttribute("transform"); t.setAttribute("x", f1(box[0]! + 14)); t.setAttribute("y", f1(box[1]! + 9 + fs)); }
    else { const x = box[0]! + 6 + fs, y = box[1]! + box[3]! - 14; t.setAttribute("x", f1(x)); t.setAttribute("y", f1(y)); t.setAttribute("transform", `rotate(-90 ${f1(x)} ${f1(y)})`); }
  }
  if (!bands.length) return;
  let c0 = Infinity, c1 = -Infinity;
  for (const c of clusters) {
    if (c.p.desk) continue;
    const b = hullBox(c);
    c0 = Math.min(c0, H ? b.y0 : b.x0); c1 = Math.max(c1, H ? b.y1 : b.x1);
  }
  if (c0 > c1) { c0 = -100; c1 = 100; }
  c0 -= H ? 54 : 30; c1 += 30;
  for (let i = 0; i < bands.length; i++) {
    const b = bands[i]!, el = bandsEl.children[i];
    if (!el) continue;
    const r = el.firstElementChild!, t = el.lastElementChild!;
    const lo = b.lo - 26, w = b.hi - b.lo + 52;
    const box = H ? [lo, c0, w, c1 - c0] : [c0, lo, c1 - c0, w];
    r.setAttribute("x", f1(box[0]!)); r.setAttribute("y", f1(box[1]!));
    r.setAttribute("width", f1(Math.max(0, box[2]!))); r.setAttribute("height", f1(Math.max(0, box[3]!)));
    const fs = Math.min(26, 11 / Math.max(view.k, 0.2));
    (t as SVGTextElement).style.fontSize = fs.toFixed(1) + "px";
    if (H) { t.removeAttribute("transform"); t.setAttribute("x", f1(box[0]! + 14)); t.setAttribute("y", f1(box[1]! + 9 + fs)); }
    else {
      // top to bottom: the label runs up the left edge, out of the blocks' way
      const x = box[0]! + 6 + fs, y = box[1]! + box[3]! - 14;
      t.setAttribute("x", f1(x)); t.setAttribute("y", f1(y)); t.setAttribute("transform", `rotate(-90 ${f1(x)} ${f1(y)})`);
    }
  }
}

function fitView() {
  const list = [...nodes.values()];
  if (!list.length) return;
  const w = canvasEl.clientWidth, h = canvasEl.clientHeight;
  const pad = bands.length ? 30 : 0;
  const x0 = Math.min(...list.map((n) => n.x - n.hw)) - 44 - pad, x1 = Math.max(...list.map((n) => n.x + n.hw)) + 50 + pad;
  const y0 = Math.min(...list.map((n) => n.y - n.hh)) - 60 - pad, y1 = Math.max(...list.map((n) => n.y + n.hh)) + 50 + pad;
  // the toolbar lies over the top of the canvas, the hint over the bottom
  const top = toolsH + 14, bottom = 26;
  const k = Math.min(1.25, (w - rightInset) / (x1 - x0), (h - top - bottom) / (y1 - y0));
  const tx = (w - rightInset) / 2 - ((x0 + x1) / 2) * k, ty = top + (h - top - bottom) / 2 - ((y0 + y1) / 2) * k;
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
let flash: Set<string> | null = null, flashTimer = 0;
function applyHighlight() {
  let ids: Set<string> | null = null, eSet: Set<GEdge> | null = null, addrs: Set<string> | null = null;
  if (hoverMsg) {
    ids = new Set([nid(hoverMsg.from), nid(hoverMsg.to)].filter(Boolean) as string[]);
    eSet = new Set(edges.filter((e) => ids!.has(e.a) && ids!.has(e.b) && e.kind !== "member" && !e.off));
  } else if (hoverNode && nodes.has(hoverNode)) {
    ids = new Set([hoverNode]);
    eSet = new Set();
    const n = nodes.get(hoverNode)!;
    // a project lights up with its own cards
    const mine = new Set([hoverNode, ...(n.kind === "project" ? clusterOf(hoverNode)?.members.map((m) => m.id) ?? [] : [])]);
    for (const id of mine) ids.add(id);
    if (n.kind === "session" && nodes.has("p:" + n.s!.project)) ids.add("p:" + n.s!.project);
    for (const e of edges) {
      if ((!mine.has(e.a) && !mine.has(e.b)) || e.off) continue;
      ids.add(e.a); ids.add(e.b); eSet.add(e);
    }
    addrs = addrsOf(hoverNode);
  } else if (flash) {
    ids = flash;
    eSet = new Set(edges.filter((e) => e.cyc));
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
/** The project under a point: its pill, or in layers anywhere on its block. */
function projectAt(p: { x: number; y: number }, except?: GNode | null): GNode | null {
  for (const c of clusters) {
    const n = c.p;
    if (n === except) continue;
    if (Math.abs(p.x - n.x) <= n.hw + 8 && Math.abs(p.y - n.y) <= n.hh + 10) return n;
    if (layered && p.x >= n.x + c.box.l && p.x <= n.x + c.box.r && p.y >= n.y + c.box.t && p.y <= n.y + c.box.b) return n;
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
  if (e.kind === "dep") {
    const linked = state.view?.graph.links.some((l) => (l.a === a && l.b === b) || (l.a === b && l.b === a));
    showMenu(ev, `${b} depends on ${a}`, [
      { label: `make it a link: ${shortName(a)} ⇄ ${shortName(b)}`, hint: "they may talk and notify each other, but neither depends on the other",
        run: async () => { if (await runEdit({ kind: "project", change: { op: "undepend", project: b, upstream: a } }) && !linked) await runEdit({ kind: "project", change: { op: "link", a, b } }); } },
      { label: `remove: ${shortName(b)} no longer uses ${shortName(a)}`, danger: true, run: () => void runEdit({ kind: "project", change: { op: "undepend", project: b, upstream: a } }) },
    ]);
  }
  else showMenu(ev, `link ${a} ⇄ ${b}`, [{ label: "remove the link", danger: true, run: () => void runEdit({ kind: "project", change: { op: "unlink", a, b } }) }]);
}
function toggleCollapse(name: string, on?: boolean) {
  const set = collapsed();
  if (on ?? !set.has(name)) set.add(name); else set.delete(name);
  state.prefs.collapsed = [...set];
  savePrefs();
  rerender();
}
function rerender() {
  if (state.view) render();
}
/** Forget where the user put a node: the layout places it again. */
function release(n: GNode) {
  n.pinned = false;
  if (n.kind === "project" && n.anchor != null) {
    delete places()[n.name!];
    n.anchor = null;
    savePrefs();
    rerender();
  }
  alpha = Math.max(alpha, 0.3);
}

function onContextMenu(ev: MouseEvent) {
  ev.preventDefault();
  const el = (ev.target as Element).closest<SVGGElement>("[data-nid]");
  const n = el ? nodes.get(el.dataset.nid!) : null;
  if (!n) return hideMenu();
  const free = { label: "Release (let the layout place it)", run: () => release(n), disabled: !n.pinned && n.anchor == null };
  if (n.kind === "session" && n.s!.past) {
    const p = n.s!.past;
    showMenu(ev, `${n.s!.title ? n.s!.title + " · " : ""}${handleTag(n.s!)} (past)`, [
      { label: "Copy its session id", run: () => copy(p.sid), hint: p.kind === "harness" ? "the harness's own id: claude --resume takes it" : "an id ABX gave it (the harness never reported one)" },
      { label: `Copy its last address (${p.addr})`, run: () => copy(p.addr) },
      ...(layered ? [] : [free]),
    ]);
  } else if (n.kind === "session") sessionMenu(ev, n.s!, [...(layered ? [] : [free]), { label: `Fold ${shortName(n.s!.project)} into one node`, run: () => toggleCollapse(n.s!.project, true) }]);
  else if (n.kind === "project") projectMenu(ev, n.name!, [
    free,
    n.count ? { label: n.collapsed ? "Show its sessions" : "Fold its sessions into the project", run: () => toggleCollapse(n.name!) } : { label: "No live sessions", run: () => {}, disabled: true },
    ...(state.prefs.shelf && isolated.includes(n.name!) ? [{ label: "Put back in the drawer", run: () => takeOut(n.name!, false) }] : []),
  ]);
  else showMenu(ev, "you (the human)", [free]);
}

function bindPointer() {
  svgEl.addEventListener("contextmenu", onContextMenu);
  svgEl.addEventListener("pointerdown", (ev) => {
    if (ev.button !== 0) return;
    const t = ev.target as Element;
    const handle = t.closest<SVGGElement>("[data-handle]");
    const el = t.closest<SVGGElement>("[data-nid]");
    // an editable line: its wide invisible stroke, or the thin visible one on top of it
    const edgeG = el ? null : t.closest<SVGGElement>("[data-edge]");
    const edgeEl = edgeG?.querySelector(".hit") ? edgeG : null;
    const node = el ? nodes.get(el.dataset.nid!) ?? null : null;
    // in layers a project is one block: dragging a card moves its project
    const mover = layered && node?.kind === "session" ? nodes.get("p:" + node.s!.project) ?? node : node;
    const at = toWorld(ev);
    drag = { sx: ev.clientX, sy: ev.clientY, moved: false, node: mover, el, vx: view.x, vy: view.y, link: handle ? node : null, fold: t.closest<SVGGElement>("[data-fold]")?.dataset.fold ?? null, askgo: t.closest<SVGGElement>("[data-askgo]")?.dataset.askgo ?? null,
      edge: edgeEl ? edges[Number(edgeEl.dataset.edge)] : null, start: mover ? { x: mover.x, y: mover.y, pinned: mover.pinned } : null, off: mover ? { x: mover.x - at.x, y: mover.y - at.y } : null };
    svgEl.setPointerCapture(ev.pointerId);
  });
  svgEl.addEventListener("pointermove", (ev) => {
    if (!drag) return;
    const dist = Math.hypot(ev.clientX - drag.sx, ev.clientY - drag.sy);
    if (dist > 4) drag.moved = true;
    if (!drag.moved) return;
    const p = toWorld(ev);
    if (drag.link) {
      // drawing a new relation from a project's + handle
      const a = drag.link as GNode;
      tempEl.setAttribute("d", `M${a.x + a.hw + 12},${a.y} L${p.x},${p.y}`);
      tempEl.style.display = "";
      setDropTarget(projectAt(p, a));
    } else if (drag.edge) {
      drag.cut = dist > 50;
      drag.edge.el.classList.toggle("cut", drag.cut);
    } else if (drag.node) {
      autoFit = false;
      drag.node.x = p.x + drag.off.x; drag.node.y = p.y + drag.off.y; drag.node.pinned = true;
      svgEl.classList.add("dragging");
      if (!layered) {
        alpha = Math.max(alpha, 0.25);
        setDropTarget(!readOnly() && drag.node.kind === "project" ? projectAt(p, drag.node) : null);
      }
    } else {
      autoFit = false;
      view.x = drag.vx + ev.clientX - drag.sx; view.y = drag.vy + ev.clientY - drag.sy;
    }
  });
  svgEl.addEventListener("pointerup", (ev) => {
    if (!drag) return;
    const d = drag;
    drag = null;
    tempEl.style.display = "none";
    svgEl.classList.remove("dragging");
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
    if (d.moved && layered && d.node?.kind === "project") {
      // dropped: the block joins the nearest lane of its band and remembers its place along it
      const n = d.node as GNode, band = bands.find((b) => b.layer === n.layer), H = horizontal();
      n.pinned = false;
      if (band) {
        const c = clusterOf(n.id);
        const at = (H ? n.x : n.y) + (c ? (H ? c.box.l + c.box.r : c.box.t + c.box.b) / 2 : 0);
        const mid = (r: { lo: number; hi: number }) => Math.abs((r.lo + r.hi) / 2 - at);
        n.lane = band.lanes.indexOf(band.lanes.reduce((a, b) => (mid(b) < mid(a) ? b : a)));
        n.anchor = H ? n.y : n.x;
        laneOf.set(n.name!, n.lane);
        places()[n.name!] = { lane: n.lane, at: Math.round(n.anchor) };
        savePrefs();
        rerender();
      }
      return;
    }
    if (!d.moved) {
      if (d.fold) return toggleCollapse(d.fold);
      if (d.askgo) {
        select({ kind: "session", addr: d.askgo });
        return goTab("todo");
      }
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
    if (n.kind === "project" && n.count && (n.collapsed || (!n.pinned && n.anchor == null))) return toggleCollapse(n.name!);
    release(n);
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

// ---- the drawer: isolated projects (no dependency, no link), as a tree with their sessions ----
function renderDrawer(v: View) {
  const tab = root.querySelector<HTMLButtonElement>(".gdrawer-tab")!, body = root.querySelector<HTMLElement>(".gdrawer-list")!;
  const busy = v.sessions.filter((s) => isolated.includes(s.project) && (s.status === "working" || s.status === "blocked")).length;
  tab.hidden = !isolated.length;
  setHtml(tab, `<span class="n">${isolated.length}</span><span>isolated</span>${busy ? `<i class="dot" title="${busy} session(s) working or blocked"></i>` : ""}`);
  if (!isolated.length) root.querySelector<HTMLElement>(".gdrawer")!.hidden = true;
  const sel = state.selected;
  setHtml(body, isolated.map((p) => {
    const mine = v.sessions.filter((s) => s.project === p).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    const path = v.graph.projects[p]?.path ? homeTilde(v.graph.projects[p]!.path) : "not declared";
    const out = state.prefs.shelf && takenOut(p);
    const kids = mine.map((s) => `<div class="skid${sel?.kind === "session" && sel.addr === s.addr ? " sel" : ""}" data-addr="${esc(s.addr)}" tabindex="0" role="button"
        title="${esc(`${s.addr}\n${s.harness} · ${s.status}${s.pane ? "" : " · not in tmux"}\nclick: details · double-click: raise its terminal · right-click: actions`)}">
        <i class="sdot st-${esc(s.status)}" style="--c:${STATUS_COLOR[s.status] ?? "var(--gone)"}"></i>
        <span class="nm">${esc(s.title || s.name)}${s.title ? `<span class="ad">${esc(s.name)}</span>` : ""}</span>
        ${s.unread ? `<span class="un">${s.unread}</span>` : ""}<span class="st" style="color:${STATUS_COLOR[s.status] ?? "var(--gone)"}">${esc(s.status)}</span></div>`).join("");
    return `<div class="sgroup" style="--h:${hue(p)}">
      <div class="shelf${sel?.kind === "project" && sel.name === p ? " sel" : ""}${out ? " out" : ""}" data-shelf="${esc(p)}" tabindex="0" role="button" title="${esc(`${p}\n${path}\nclick: details · right-click: actions · drag onto the graph: put it there · drag onto a project: relate them`)}">
        <span class="grip" aria-hidden="true">⋮⋮</span><span class="pchip">${esc(cut(shortName(p), 26))}</span><span class="cnt">${mine.length ? `${mine.length} session${mine.length > 1 ? "s" : ""}` : "no live sessions"}</span>
        ${state.prefs.shelf ? `<button type="button" class="pin" data-pin="${esc(p)}" aria-pressed="${out}" title="${out ? "on the graph: click to keep it in the drawer only" : "put it on the graph (it stays isolated)"}" aria-label="${out ? "Put back in the drawer" : "Put on the graph"}"><svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M9.6 1.6l4.8 4.8-1.3.5-2.2 2.2.2 3.3-1 1-2.9-2.9-3.9 3.9-.7-.7 3.9-3.9-2.9-2.9 1-1 3.3.2 2.2-2.2z"/></svg></button>` : ""}</div>
      ${kids ? `<div class="skids">${kids}</div>` : ""}</div>`;
  }).join("") || `<div class="dim">every project is related to another one</div>`);
  (root.querySelector(".gshelf") as HTMLInputElement).checked = !state.prefs.shelf;
}
const drawerShut = () => root.querySelector<HTMLElement>(".gdrawer")!.hidden !== false;
function openDrawer(on: boolean) {
  root.querySelector<HTMLElement>(".gdrawer")!.hidden = !on;
  root.querySelector(".gdrawer-tab")!.setAttribute("aria-expanded", String(on));
}
/** The drawer acts like the graph: click selects, double-click raises, right-click opens the same menus; drag a project onto the graph to relate it. */
function bindDrawer() {
  const drawer = root.querySelector<HTMLElement>(".gdrawer")!, ghost = root.querySelector<HTMLElement>(".gghost")!;
  const sessionAt = (t: EventTarget | null) => {
    const addr = (t as HTMLElement).closest<HTMLElement>("[data-addr]")?.dataset.addr;
    return addr ? state.view?.sessions.find((s) => s.addr === addr) ?? null : null;
  };
  let d: { name: string; sx: number; sy: number; moved: boolean } | null = null;
  drawer.addEventListener("pointerdown", (ev) => {
    const row = (ev.target as HTMLElement).closest<HTMLElement>("[data-shelf]");
    if (!row || ev.button !== 0 || (ev.target as HTMLElement).closest("[data-pin]")) return;
    d = { name: row.dataset.shelf!, sx: ev.clientX, sy: ev.clientY, moved: false };
    drawer.setPointerCapture(ev.pointerId);
  });
  drawer.addEventListener("pointermove", (ev) => {
    if (!d) return;
    if (Math.hypot(ev.clientX - d.sx, ev.clientY - d.sy) > 5 && !d.moved) {
      d.moved = true;
      ghost.style.setProperty("--h", String(hue(d.name)));
      ghost.textContent = cut(shortName(d.name), 24);
      ghost.hidden = false;
      drawer.classList.add("away");
    }
    if (!d.moved) return;
    ghost.style.left = ev.clientX + 10 + "px"; ghost.style.top = ev.clientY + 8 + "px";
    setDropTarget(!readOnly() && overCanvas(ev) ? projectAt(toWorld(ev)) : null);
  });
  const overCanvas = (ev: PointerEvent) => {
    const r = svgEl.getBoundingClientRect(), dr = drawer.getBoundingClientRect();
    return ev.clientX >= r.left && ev.clientX < Math.min(r.right, dr.left) && ev.clientY >= r.top && ev.clientY <= r.bottom;
  };
  const end = (ev: PointerEvent) => {
    if (!d) return;
    const cur = d;
    d = null;
    ghost.hidden = true;
    drawer.classList.remove("away");
    const target = dropTarget;
    setDropTarget(null);
    if (!cur.moved) return select(state.selected?.kind === "project" && state.selected.name === cur.name ? null : { kind: "project", name: cur.name });
    if (target) relationMenu(ev, cur.name, target.name!);
    // dropped on empty canvas: it comes out of the drawer and stays isolated (a view setting, so it works on a read-only monitor too)
    else if (ev.type === "pointerup" && overCanvas(ev) && state.prefs.shelf && !takenOut(cur.name)) takeOut(cur.name, true, toWorld(ev));
    else if (ev.type === "pointerup" && overCanvas(ev)) toast("it is on the graph already; drop it on a project to relate the two");
  };
  drawer.addEventListener("pointerup", end);
  drawer.addEventListener("pointercancel", end);
  drawer.addEventListener("click", (ev) => {
    const pin = (ev.target as HTMLElement).closest<HTMLElement>("[data-pin]");
    if (pin) return takeOut(pin.dataset.pin!, !takenOut(pin.dataset.pin!));
    const s = sessionAt(ev.target);
    if (s) select(state.selected?.kind === "session" && state.selected.addr === s.addr ? null : { kind: "session", addr: s.addr });
  });
  drawer.addEventListener("dblclick", (ev) => {
    const s = sessionAt(ev.target);
    if (!s) return;
    select({ kind: "session", addr: s.addr });
    if (readOnly() || !s.pane) toast(readOnly() ? "read-only monitor: cannot raise a terminal" : "this session is not in tmux: nothing to raise");
    else void raise(s.addr);
  });
  drawer.addEventListener("contextmenu", (ev) => {
    const s = sessionAt(ev.target), row = (ev.target as HTMLElement).closest<HTMLElement>("[data-shelf]");
    if (!s && !row) return;
    ev.preventDefault();
    if (s) sessionMenu(ev, s);
    else {
      const name = row!.dataset.shelf!;
      projectMenu(ev, name, [
        ...(state.prefs.shelf ? [{ label: takenOut(name) ? "Put back in the drawer" : "Put on the graph", run: () => takeOut(name, !takenOut(name)) }] : []),
        { label: "Show all isolated projects on the graph", run: () => { state.prefs.shelf = false; savePrefs(); autoFit = true; rerender(); } },
      ]);
    }
  });
  drawer.addEventListener("keydown", (ev) => {
    if (ev.key !== "Enter" && ev.key !== " ") return;
    const s = sessionAt(ev.target), row = (ev.target as HTMLElement).closest<HTMLElement>("[data-shelf]");
    if ((!s && !row) || (ev.target as HTMLElement).closest("[data-pin]")) return;
    ev.preventDefault();
    select(s ? { kind: "session", addr: s.addr } : { kind: "project", name: row!.dataset.shelf! });
  });
}

// ---- toolbar and legend ----
function relayout() {
  posCache.clear();
  laneExt.clear();
  laneOf.clear();
  bands = [];
  const had = Object.keys(places()).length;
  state.prefs.places[state.prefs.layout === "td" ? "td" : "lr"] = {};
  if (had) savePrefs();
  for (const n of nodes.values()) { n.pinned = false; n.vx = n.vy = 0; n.anchor = null; }
  layered = false; // so the next update places every block again
  autoFit = true;
  alpha = 1;
  rerender();
}
function setLayout(layout: "lr" | "td" | "free") {
  if (state.prefs.layout === layout) return;
  state.prefs.layout = layout;
  savePrefs();
  laneExt.clear();
  bands = [];
  layered = false;
  autoFit = true;
  alpha = 1;
  syncToolbar();
  rerender();
}
function setPast(on: boolean) {
  state.prefs.showPast = on;
  savePrefs();
  syncToolbar();
  autoFit = true;
  rerender();
}
function setMode(mode: "live" | "history") {
  state.prefs.mode = mode;
  savePrefs();
  syncToolbar();
  rerender();
}
function setLine(id: string, show: boolean) {
  const hid = hiddenLines();
  if (show) hid.delete(id); else hid.add(id);
  state.prefs.hideLines = LINES.map((l) => l.id).filter((x) => hid.has(x));
  savePrefs();
  syncToolbar();
  rerender();
}
function setDeskLines(show: boolean) {
  state.prefs.hideDesk = !show;
  savePrefs();
  syncToolbar();
  rerender();
}
function setAllFolded(fold: boolean) {
  state.prefs.collapsed = fold ? [...new Set((state.view?.sessions ?? []).map((s) => s.project))] : [];
  savePrefs();
  autoFit = true;
  rerender();
}
function toggleLegend() {
  state.prefs.legendOpen = !state.prefs.legendOpen;
  savePrefs();
  syncToolbar();
}
/** The warning next to the toolbar when projects depend on each other in a circle. */
function syncCycles() {
  const b = root.querySelector<HTMLButtonElement>(".gcycle")!;
  const cycles = layering?.cycles ?? [];
  b.hidden = !cycles.length;
  if (cycles.length) b.title = cycles.map((c) => c.map(shortName).join(" ⇄ ")).join("\n") + "\nclick for what to do";
}
function explainCycles() {
  const cycles = layering?.cycles ?? [];
  if (!cycles.length) return;
  toast(`${cycles.map((c) => c.map(shortName).join(", ")).join("; ")}: these projects depend on each other in a circle (the amber arrows). A dependency means "cannot work without". If one of them only notifies the other, ${readOnly() ? "turn that dependency into a link" : "click that arrow and make it a link"}.`, true);
  flash = new Set(cycles.flat().map((p) => "p:" + p));
  clearTimeout(flashTimer);
  flashTimer = window.setTimeout(() => { flash = null; applyHighlight(); }, 6000);
  applyHighlight();
}
function syncToolbar() {
  root.querySelector("[data-mode=live]")!.setAttribute("aria-pressed", String(state.prefs.mode === "live"));
  root.querySelector(".gspan-wrap")!.classList.toggle("on", state.prefs.mode === "history");
  (root.querySelector(".gspan") as HTMLSelectElement).value = String(SPANS.some((s) => s[0] === state.prefs.span) ? state.prefs.span : DAY_MS);
  (root.querySelector(".quiet") as HTMLInputElement).checked = state.prefs.hideQuiet;
  (root.querySelector(".pastOn") as HTMLInputElement).checked = state.prefs.showPast;
  (root.querySelector(".gpast-tog") as HTMLElement).hidden = state.prefs.mode !== "history";
  (root.querySelector(".deskon") as HTMLInputElement).checked = !state.prefs.hideDesk;
  (root.querySelector(".gdesk-tog") as HTMLElement).hidden = !desks.size;
  for (const b of root.querySelectorAll<HTMLElement>("[data-layout]")) b.setAttribute("aria-pressed", String(b.dataset.layout === state.prefs.layout));
  const hid = hiddenLines();
  for (const c of root.querySelectorAll<HTMLInputElement>("input[data-line]")) c.checked = !hid.has(c.dataset.line!);
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-line]")) { b.setAttribute("aria-pressed", String(!hid.has(b.dataset.line!))); b.disabled = hid.has("talk") && hid.has("inner"); }
  const legend = root.querySelector<HTMLElement>(".glegend")!;
  legend.classList.toggle("shut", !state.prefs.legendOpen);
  legend.querySelector(".glegend-head")!.setAttribute("aria-expanded", String(state.prefs.legendOpen));
  legend.querySelector(".n")!.textContent = hid.size ? `${hid.size} hidden` : "";
}

// ---- side panel ----
const HUES = [0, 28, 48, 90, 140, 172, 200, 222, 262, 292, 326];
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
    const L = layering;
    const where = spec?.desk ? "desk: talks with every project, drawn above the layers" : isolated.includes(p) ? "isolated: no dependency, no link" : L && L.layer.has(p) ? bandLabel(L.layer.get(p)!) : "";
    const list = (label: string, xs: string[]) => xs.length ? `<div class="row"><span class="dim">${label}</span><span>${xs.map((x) => `<b>${esc(shortName(x))}</b>`).join(", ")}</span></div>` : "";
    const ro = readOnly();
    // how it is shown: a name and a colour of your choice (the name in the project file stays its identity)
    const look = `<div class="look"><label class="dim" for="gname">shown as</label>
        <input id="gname" type="text" class="gname" maxlength="40" value="${esc(spec?.label ?? "")}" placeholder="${esc(autoShortName(p))}" data-proj="${esc(p)}" ${ro ? "disabled" : ""} title="the name this project has in the monitor; empty: ${esc(autoShortName(p))}. Enter saves">
        <span class="dim">colour</span><span class="swatches" role="group" aria-label="Colour">
          <button class="sw-auto${spec?.hue == null ? " on" : ""}" data-hue="" ${ro ? "disabled" : ""} title="the default colour for this name" style="--h:${autoHue(p)}">auto</button>
          ${HUES.map((h) => `<button class="swatch${spec?.hue === h ? " on" : ""}" data-hue="${h}" ${ro ? "disabled" : ""} style="--h:${h}" title="hue ${h}" aria-label="hue ${h}"></button>`).join("")}</span></div>`;
    html = `<h3 style="--h:${hue(p)};color:var(--p-text)">Project</h3><div class="row"><b>${esc(shortName(p))}</b><button data-close class="ghost" title="Clear the selection (Esc)" aria-label="Clear the selection">✕</button></div>
      <div class="dim mono">${esc(p)}</div>
      <div class="dim mono">${esc(spec?.path ? homeTilde(spec.path) : "not declared in projects.yaml")}</div>
      ${where ? `<div class="dim">${esc(where)}</div>` : ""}
      ${look}
      <div style="margin-top:6px">${live.map((s) => `<div class="row"><span>${who(s.addr)}</span><span class="dim">${esc(s.status)}</span></div>`).join("") || `<div class="dim">no live sessions</div>`}</div>
      <div style="margin-top:6px">${list("uses", ups)}${list("used by", downs)}${list("linked with", links)}${list(`desk work (${spanLabel()})`, deskPartners.get(p) ?? [])}</div>
      ${spec?.formerly?.length ? `<div class="row"><span class="dim" title="earlier names: history under them is this project's">formerly</span><span class="mono">${spec.formerly.map(esc).join(", ")}</span></div>` : ""}
      <div class="actions"><button data-goto="projects">edit relations</button>${live.length ? `<button data-collapse="${esc(p)}">${collapsed().has(p) ? "show sessions" : "fold sessions"}</button>` : ""}</div>
      ${ro ? "" : `<div class="merge" title="this project is another one under an earlier name (a moved or renamed folder): its relations and history join that one, and its name becomes a former name there"><select class="gmerge" aria-label="Merge ${esc(p)} into"><option value="">merge into…</option>${projectNames(v).filter((x) => x !== p).map((x) => `<option value="${esc(x)}">${esc(shortName(x))}${shortName(x) !== x ? ` (${esc(x)})` : ""}</option>`).join("")}</select><button data-merge="${esc(p)}" class="danger" disabled>merge</button></div>`}`;
  } else if (sel?.kind === "session" && pastShown.has(sel.addr)) {
    const p = pastShown.get(sel.addr)!, s = pastCard(p);
    const kv = (k: string, val: string) => val ? `<dt>${k}</dt><dd>${val}</dd>` : "";
    html = `<h3 style="color:var(--gone)">Past session</h3><div class="row"><b>${esc(s.title || handleTag(s))}</b><button data-close class="ghost" title="Clear the selection (Esc)" aria-label="Clear the selection">✕</button></div>
      <dl class="kv">${kv("name", esc(handleTag(s)))}${kv("last address", `<span class="mono">${esc(p.addr)}</span>`)}${kv("harness", esc(p.harness))}${kv("session id", `<span class="mono">${esc(p.sid)}</span>`)}${kv("from", esc(new Date(p.first_seen).toLocaleString()))}${kv("ended", p.ended_at ? esc(ago(p.ended_at)) : "no: another session holds its address now")}${kv(spanLabel(), `${p.sent} sent · ${p.recv} received${p.last ? ` · last ${esc(ago(p.last))}` : ""}`)}${kv("continues", p.prev_sid ? `<span class="mono">${esc(p.prev_sid)}</span>` : "")}</dl>
      <div class="dim">A conversation that no longer runs. Its history stays its own: a new session at the same address starts with none. Resume it with <code>claude --resume ${esc(p.kind === "harness" ? p.sid : "…")}</code>.</div>`;
  } else if (sel?.kind === "session") {
    const s = v.sessions.find((x) => x.addr === sel.addr);
    if (s) {
      const a = act.get(s.addr);
      const kv = (k: string, val: string) => val ? `<dt>${k}</dt><dd>${val}</dd>` : "";
      html = `<h3 style="color:${STATUS_COLOR[s.status]}">Session · ${esc(s.status)}</h3><div class="row"><b>${esc(s.title || s.name)}</b><button data-close class="ghost" title="Clear the selection (Esc)" aria-label="Clear the selection">✕</button></div>
        <dl class="kv">${kv("address", `<span class="mono">${esc(s.addr)}</span>`)}${kv("harness", esc(s.harness))}${kv("pane", s.pane ? `<span class="mono">${esc(s.pane)}</span>` : "not in tmux")}${kv("do not disturb", s.dnd ? esc(s.dnd_note || "on") : "")}${kv("role", esc(s.role))}${kv("focus", esc(s.focus))}${kv("helper of", s.owner ? `<span class="mono">${esc(s.owner)}</span>` : "")}${kv("24 h", a ? `${a.sent} sent · ${a.recv} received · last ${ago(a.last)}` : "no messages")}${kv("unread", s.unread ? String(s.unread) : "")}</dl>
        <div class="actions">${!readOnly() && s.pane ? `<button data-raise="${esc(s.addr)}">raise terminal</button>` : ""}<button data-goto="messages">conversations</button><button data-goto="timeline">timeline</button>${asksOf(s.addr).length ? `<button data-goto="todo" class="askbtn">${asksOf(s.addr).length} to do</button>` : ""}</div>`;
    }
  }
  const box = root.querySelector(".gsel")!;
  // do not redraw under a name being typed
  const typing = document.activeElement as HTMLElement | null;
  if (typing?.classList.contains("gname") && box.contains(typing) && typing.dataset.proj === (sel?.kind === "project" ? sel.name : "")) return;
  // nor under a merge being chosen
  const merging = box.querySelector<HTMLSelectElement>(".gmerge");
  if (merging?.value && sel?.kind === "project" && box.querySelector<HTMLElement>("[data-merge]")?.dataset.merge === sel.name) return;
  setHtml(box, html);
}
function saveLabel(inp: HTMLInputElement) {
  const p = inp.dataset.proj!, label = inp.value.replace(/\s+/g, " ").trim();
  if (label === (state.view?.graph.projects[p]?.label ?? "")) return;
  void runEdit({ kind: "project", change: { op: "style", project: p, label: label || null } });
}

function render() {
  const v = state.view;
  if (!v) return;
  // desk lines always use the history window, in Live too
  const anyDesk = Object.values(v.graph.projects).some((p) => p.desk);
  if ((state.prefs.mode === "history" || anyDesk) && state.prefs.span !== DAY_MS) void loadTraffic(state.prefs.span);
  toolsH = (root.querySelector(".gtools") as HTMLElement).offsetHeight || 30;
  rightInset = state.prefs.legendOpen && canvasEl.clientWidth > 900 ? 244 : isolated.length ? 30 : 0;
  updateGraph(v, state.log);
  renderSide(v);
}

export const graphView: ViewModule = {
  id: "graph",
  label: "Graph",
  hint: "who works with whom; edit project relations",
  mount(el) {
    root = el;
    const sample = (cls: string) => `<svg class="sw" viewBox="0 0 30 8" aria-hidden="true"><path class="${cls}" d="M2,4H28"/></svg>`;
    const lineRow = (l: (typeof LINES)[number]) => `<label title="${esc(l.hint)}"><input type="checkbox" data-line="${l.id}" checked>${sample(l.sw)}${esc(l.label)}</label>`;
    el.innerHTML = `<div class="gcanvas"><svg aria-label="Collaboration graph"></svg>
        <div class="gtools toolbar">
          <span class="seg" role="group" aria-label="Which conversations to draw">
            <button data-mode="live" title="conversations of the last 10 minutes and open waits (L)"><span class="dot"></span>Live</button>
            <span class="gspan-wrap" title="everyone who talked in a longer window (H)"><span class="lbl">History</span><select class="gspan" aria-label="History window">${SPANS.map(([ms, label]) => `<option value="${ms}">${label}</option>`).join("")}</select></span>
          </span>
          <label class="tog gpast-tog" title="History: draw sessions that ended, or whose address a new session took, as faded cards (P); up to ${PAST_CAP} a project, the others are counted on its pill"><input type="checkbox" class="pastOn"> past sessions</label>
          <label class="tog" title="hide sessions that are idle and have no conversation in this view (Q)"><input type="checkbox" class="quiet"> hide quiet</label>
          <label class="tog gdesk-tog" title="draw the lines between desks and the others: desk exchanges, conversations, waits and their moving dots (B)" hidden><input type="checkbox" class="deskon"> desk lines</label>
          <span class="seg" role="group" aria-label="Layout">
            <button data-layout="lr" title="layers from left to right: upstream projects on the left, the ones that use them to the right (Y)">layers →</button>
            <button data-layout="td" title="layers from top to bottom: upstream projects on top, the ones that use them below (Y)">layers ↓</button>
            <button data-layout="free" title="no layers: a free force layout (Y)">free</button>
          </span>
          <span class="seg" role="group" aria-label="Sessions">
            <button data-act="collapse" title="fold every project: show the projects and their relations only (C)">projects only</button>
            <button data-act="expand" title="show every session (E)">all sessions</button>
          </span>
          <span class="sepv"></span>
          <button class="ghost" data-act="fit" title="fit the whole graph in the window (F)">fit</button>
          <button class="ghost" data-act="relayout" title="forget every place you chose and lay the graph out again (R)">re-layout</button>
          <button class="gcycle" data-act="cycle" hidden>⚠ dependency circle</button>
        </div>
        <div class="glegend">
          <button class="glegend-head" type="button" title="the legend: tick a line to draw it (G)">Legend <span class="n"></span></button>
          <div class="glegend-body">
            ${LINES.filter((l) => l.id === "dep" || l.id === "link" || l.id === "desk").map(lineRow).join("")}
            <div class="row-dim">${sample("e-dep cyc")}dependency in a circle</div>
            ${lineRow(LINES.find((l) => l.id === "talk")!)}
            ${lineRow(LINES.find((l) => l.id === "inner")!)}
            <div class="row-dim">${sample("e-talk fresh")}running dashes: within 90 s</div>
            <div class="row-dim">${sample("e-talk old")}dotted: over 1 h ago (History)</div>
            <div class="kinds" role="group" aria-label="Messages counted as conversation">${LINES.filter((l) => l.sub).map((l) => `<button type="button" class="kindtog k-${l.id}" data-line="${l.id}" aria-pressed="true" title="${esc(l.hint)}">${esc(l.label)}</button>`).join("")}</div>
            ${LINES.filter((l) => ["wait", "flow", "owner"].includes(l.id)).map(lineRow).join("")}
            <div class="sep"></div>
            <div class="row-dim"><i class="sdot" style="--c:var(--idle)"></i>idle <i class="sdot" style="--c:var(--working)"></i>working <i class="sdot" style="--c:var(--blocked)"></i>blocked</div>
            <div class="row-dim"><i class="sdot" style="--c:var(--starting)"></i>starting <i class="sdot" style="--c:var(--gone)"></i>gone · dashed card: helper</div>
            <div class="row-dim">faded card: past session (History); +N on a project: more of them</div>
            <div class="row-dim">moving dot: a message of the last 20 s</div>
            <div class="actions"><button type="button" data-lines="all">show all</button><button type="button" data-lines="projects" title="only the project relations: no conversations">relations only</button></div>
          </div>
        </div>
        <button class="gdrawer-tab" type="button" hidden aria-expanded="false" title="isolated projects: no dependency and no link (D)"></button>
        <aside class="gdrawer" hidden aria-label="Isolated projects">
          <div class="gdrawer-head"><b>Isolated projects</b><button class="ghost" data-drawer="close" aria-label="Close">✕</button></div>
          <p class="dim">No dependency and no link. Right-click a project or a session for its actions; double-click a session to raise its terminal; drag a project onto the graph (or use its pin) to put it there; drag it onto another project to relate the two.</p>
          <div class="gdrawer-list"></div>
          <label class="tog"><input type="checkbox" class="gshelf"> show all of them on the graph</label>
        </aside>
        <div class="gghost pchip" hidden></div>
        <div class="gempty" hidden><div><b>No sessions to show.</b><br>Sessions appear here when a Claude Code or Codex session with ABX installed starts (<code>abx install</code>, then <code>abx doctor</code>).<br>If you hid quiet sessions, press <kbd>Q</kbd> to show them again.</div></div>
        <div class="ghint">click: select · right-click: actions · drag: move a project along its lane · drag a project's <b>+</b> onto another: relate them · click an arrow: change or remove · wheel: zoom</div>
      </div>
      <aside class="side">
        <section class="gsel"></section>
        <section class="gprops"></section>
        <section><h3>Messages <span class="n glogcount"></span></h3><div class="glogfilter"></div><div class="glog"></div></section>
        <section><h3>Project-graph changes <span class="n">24 h</span></h3><div class="gchanges"></div></section>
      </aside>`;
    canvasEl = el.querySelector(".gcanvas")!;
    svgEl = el.querySelector("svg")!;
    const marker = (id: string, color: string, size: number, orient = "auto") => `<marker id="${id}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="${size}" markerHeight="${size}" orient="${orient}"><path d="M0,0L10,5L0,10z" fill="var(--${color})"/></marker>`;
    svgEl.innerHTML = `<defs><linearGradient id="g-sheen" x1="0" y1="0" x2="0" y2="1"><stop offset="0" style="stop-color:var(--sheen);stop-opacity:.2"/><stop offset=".55" style="stop-color:var(--sheen);stop-opacity:0"/></linearGradient>${marker("a-dep", "dep", 7)}${marker("a-cyc", "working", 7)}${marker("a-flow", "flow", 6)}${marker("a-talk", "talk", 5, "auto-start-reverse")}${marker("a-inner", "inner", 5, "auto-start-reverse")}${marker("a-wait", "wait", 5)}${marker("a-new", "flow", 7)}</defs>
      <g class="vp"><g class="gbands"></g><g class="gunder"></g><g class="ghulls"></g><g class="gedges"></g><g class="gparts"></g><g class="gnodes"></g><path class="e-new" marker-end="url(#a-new)" style="display:none"/></g>`;
    vpEl = svgEl.querySelector(".vp")!;
    bandsEl = svgEl.querySelector(".gbands")!;
    underEl = svgEl.querySelector(".gunder")!;
    hullsEl = svgEl.querySelector(".ghulls")!;
    edgesEl = svgEl.querySelector(".gedges")!;
    partEl = svgEl.querySelector(".gparts")!;
    nodesEl = svgEl.querySelector(".gnodes")!;
    tempEl = svgEl.querySelector(".e-new")!;
    const sans = cssVar("--sans"), mono = cssVar("--mono");
    F1 = "600 12.5px " + sans; F2 = "10.5px " + mono; FP = "700 12.5px " + sans;
    bindPointer();
    bindDrawer();
    el.querySelector(".gtools")!.addEventListener("click", (e) => {
      const b = (e.target as HTMLElement).closest("button");
      if (!b) return;
      if (b.dataset.mode) setMode(b.dataset.mode as "live" | "history");
      else if (b.dataset.layout) setLayout(b.dataset.layout as "lr" | "td" | "free");
      else if (b.dataset.act === "cycle") explainCycles();
      else if (b.dataset.act === "relayout") relayout();
      else if (b.dataset.act === "fit") autoFit = true;
      else if (b.dataset.act === "collapse") setAllFolded(true);
      else if (b.dataset.act === "expand") setAllFolded(false);
    });
    // choosing a window (or just opening the list) switches to history
    const span = el.querySelector<HTMLSelectElement>(".gspan")!;
    span.addEventListener("change", () => { state.prefs.span = Number(span.value) || 0; state.prefs.mode = "history"; savePrefs(); syncToolbar(); rerender(); });
    el.querySelector(".gspan-wrap")!.addEventListener("pointerdown", () => { if (state.prefs.mode !== "history") setMode("history"); });
    span.addEventListener("focus", () => { if (state.prefs.mode !== "history") setMode("history"); });
    el.querySelector(".deskon")!.addEventListener("change", (e) => setDeskLines((e.target as HTMLInputElement).checked));
    el.querySelector(".pastOn")!.addEventListener("change", (e) => setPast((e.target as HTMLInputElement).checked));
    el.querySelector(".quiet")!.addEventListener("change", (e) => {
      state.prefs.hideQuiet = (e.target as HTMLInputElement).checked;
      savePrefs();
      autoFit = true;
      rerender();
    });
    const legend = el.querySelector<HTMLElement>(".glegend")!;
    legend.addEventListener("change", (e) => {
      const c = e.target as HTMLInputElement;
      if (c.dataset.line) setLine(c.dataset.line, c.checked);
    });
    legend.addEventListener("click", (e) => {
      const b = (e.target as HTMLElement).closest("button");
      if (!b) return;
      if (b.classList.contains("glegend-head")) toggleLegend();
      else if (b.dataset.line) setLine(b.dataset.line, b.getAttribute("aria-pressed") !== "true");
      else if (b.dataset.lines) {
        state.prefs.hideLines = b.dataset.lines === "all" ? [] : ["talk", "inner", "wait", "flow", "owner"];
        savePrefs(); syncToolbar(); rerender();
      }
    });
    el.querySelector(".gdrawer-tab")!.addEventListener("click", () => openDrawer(drawerShut()));
    el.querySelector(".gdrawer")!.addEventListener("click", (e) => {
      if ((e.target as HTMLElement).closest("[data-drawer=close]")) openDrawer(false);
    });
    el.querySelector(".gshelf")!.addEventListener("change", (e) => {
      state.prefs.shelf = !(e.target as HTMLInputElement).checked;
      savePrefs();
      autoFit = true;
      rerender();
    });
    const side = el.querySelector<HTMLElement>(".side")!;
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
      if (b.dataset.merge) {
        const into = (root.querySelector(".gmerge") as HTMLSelectElement | null)?.value;
        if (into) return void runEdit({ kind: "project", change: { op: "merge", project: b.dataset.merge, into } }).then((ok) => ok && select({ kind: "project", name: into }));
        return;
      }
      if (b.dataset.decide) return void runEdit({ kind: "decide", id: b.dataset.decide, approve: !!b.dataset.ok });
      if (b.dataset.hue !== undefined && state.selected?.kind === "project") return void runEdit({ kind: "project", change: { op: "style", project: state.selected.name, hue: b.dataset.hue === "" ? null : Number(b.dataset.hue) } });
    });
    side.addEventListener("change", (e) => {
      const m = e.target as HTMLSelectElement;
      if (!m.classList.contains("gmerge")) return;
      const btn = side.querySelector<HTMLButtonElement>("[data-merge]");
      if (btn) { btn.disabled = !m.value; btn.textContent = m.value ? `merge into ${shortName(m.value)}` : "merge"; }
    });
    side.addEventListener("keydown", (e) => {
      const t = e.target as HTMLInputElement;
      if (!t.classList?.contains("gname")) return;
      if (e.key === "Enter") { saveLabel(t); t.blur(); }
      else if (e.key === "Escape") { t.value = state.view?.graph.projects[t.dataset.proj!]?.label ?? ""; }
    });
    side.addEventListener("focusout", (e) => {
      const t = e.target as HTMLInputElement;
      if (t.classList?.contains("gname")) saveLabel(t);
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
    else if (k === "p") { if (state.prefs.mode !== "history") return false; setPast(!state.prefs.showPast); }
    else if (k === "q") { state.prefs.hideQuiet = !state.prefs.hideQuiet; savePrefs(); syncToolbar(); autoFit = true; rerender(); }
    else if (k === "b") { if (desks.size) setDeskLines(!!state.prefs.hideDesk); else return false; }
    else if (k === "r") relayout();
    else if (k === "y") setLayout(state.prefs.layout === "lr" ? "td" : state.prefs.layout === "td" ? "free" : "lr");
    else if (k === "f") autoFit = true;
    else if (k === "c") setAllFolded(true);
    else if (k === "e") setAllFolded(false);
    else if (k === "g") toggleLegend();
    else if (k === "d") openDrawer(drawerShut() && isolated.length > 0);
    else return false;
    return true;
  },
  shortcuts: [["L", "live: the last 10 minutes"], ["H", "history: the window chosen next to it"], ["P", "history: past sessions on or off"], ["Q", "hide quiet sessions"], ["B", "desk lines on or off (when there are desks)"], ["Y", "layout: layers left to right, top to bottom, free"],
    ["C / E", "projects only / all sessions"], ["G", "open or close the legend"], ["D", "open or close the drawer of isolated projects"], ["F", "fit the graph in the window"], ["R", "lay the graph out again"]],
};
