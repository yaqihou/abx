/**
 * One shared state for every tab: the daemon snapshot, the last 24 h of
 * messages (merged by id), the selection and saved preferences. Views
 * subscribe and re-render from it; only the visible view does real work.
 */
import type { Ask, AuditRow, Edit, Message, Past, Selection, Session, System, Traffic, View } from "./types.ts";
import { setProjectStyles } from "./util.ts";

export const POLL_MS = 1500;
/** Longest wait between retries while the daemon is unreachable. */
export const MAX_BACKOFF_MS = 15000;
export const DAY_MS = 24 * 3600 * 1000;

export interface Prefs {
  tab: string;
  mode: "live" | "history";
  hideQuiet: boolean;
  collapsed: string[];
  sessionsSort: string;
  sessionsGroup: boolean;
  timelineSpan: number;
  officeNames: "title" | "address";
  /** Graph: layers left to right, layers top to bottom, or a free force layout. */
  layout: "lr" | "td" | "free";
  /** Graph: kinds of line not drawn (dep, link, talk, request, reply, notify, wait, flow, owner). */
  hideLines: string[];
  /** Graph: how far back "history" looks, in ms (0: all time). */
  span: number;
  legendOpen: boolean;
  /** Graph: projects with no relation wait in the drawer instead of on the canvas. */
  shelf: boolean;
  /** Graph: isolated projects the user took out of the drawer, onto the canvas. */
  onCanvas: string[];
  /** Graph: where the user put a project, per layered layout: its lane and its place along it. */
  places: { lr: Record<string, { lane: number; at: number }>; td: Record<string, { lane: number; at: number }> };
  /** Graph: no lines between desks and the others (desk exchanges, conversations, waits, moving dots). */
  hideDesk: boolean;
  /** History: draw past sessions (ended, or whose address a new session took) as faded cards. */
  showPast: boolean;
  /** "system" follows prefers-color-scheme. */
  theme: "system" | "light" | "dark";
}

const DEFAULT_PREFS: Prefs = {
  tab: "graph", mode: "live", hideQuiet: false, collapsed: [], sessionsSort: "project", sessionsGroup: true, timelineSpan: 6 * 3600 * 1000, officeNames: "title", layout: "lr", hideLines: [], span: 24 * 3600 * 1000, legendOpen: true, shelf: true, onCanvas: [], places: { lr: {}, td: {} }, hideDesk: false, showPast: true, theme: "system",
};

function loadPrefs(): Prefs {
  try {
    const p: Prefs = { ...DEFAULT_PREFS, ...JSON.parse(localStorage.getItem("abx.web") || "{}") };
    // nested and list values may be missing or damaged in what an older page stored
    p.places = { lr: { ...(p.places?.lr ?? {}) }, td: { ...(p.places?.td ?? {}) } };
    if (!Array.isArray(p.hideLines)) p.hideLines = [];
    if (!Array.isArray(p.collapsed)) p.collapsed = [];
    if (!Array.isArray(p.onCanvas)) p.onCanvas = [];
    if (typeof p.span !== "number") p.span = DAY_MS;
    return p;
  } catch {
    return { ...DEFAULT_PREFS, places: { lr: {}, td: {} } };
  }
}

export const state = {
  token: "",
  /** The page was opened from another device, where the monitor is read-only. */
  remote: false,
  view: null as View | null,
  /** Messages of the last 24 h, oldest first. */
  log: [] as Message[],
  /** Status changes (audit "status" events), loaded on demand by the timeline and office. */
  statusLog: [] as AuditRow[],
  /** Who talked to whom over a window other than the view's 24 h (the graph's longer history). */
  wide: null as { span: number; traffic: Traffic[]; past: Past[]; at: number } | null,
  /** Every past conversation (Sessions tab, "past"), loaded on demand. */
  past: null as Past[] | null,
  /** The processes behind the page (daemon, monitor, shims) and their builds. */
  system: null as System | null,
  systemError: "",
  selected: null as Selection,
  prefs: loadPrefs(),
  error: "",
  /** Messages that arrived since the previous poll (for animations). */
  fresh: [] as Message[],
  /** Connection: when the last poll succeeded, how many failed in a row, when the next try is. */
  lastOk: 0,
  failures: 0,
  nextTry: 0,
  /** Polling stops while the page is hidden (no cost when nobody looks). */
  paused: false,
};

export const savePrefs = () => localStorage.setItem("abx.web", JSON.stringify(state.prefs));
export const readOnly = () => !state.token;
/** Why there are no edits here, in a few words. */
export const readOnlyWhy = () => (state.remote ? "read-only on this device: edit on the machine that runs abx web" : "read-only monitor: start abx web without --read-only to edit");

type Listener = () => void;
const listeners = new Set<Listener>();
export const subscribe = (f: Listener) => (listeners.add(f), () => listeners.delete(f));
export function emit() {
  for (const f of listeners) {
    try {
      f();
    } catch (e) {
      console.error(e);
    }
  }
}

export function select(sel: Selection) {
  state.selected = sel;
  emit();
}
export const isSelected = (s: Session) => state.selected?.kind === "session" && state.selected.addr === s.addr;
export const sessionOf = (addr: string) => state.view?.sessions.find((s) => s.addr === addr);

// ---- daemon access (through abx web) ----
async function getJson<T>(path: string): Promise<T> {
  const r = await fetch(path, { headers: { accept: "application/json" } });
  const j = await r.json();
  if (j?.error) throw new Error(j.error);
  return j as T;
}

export async function post(body: Edit | { kind: "raise"; addr: string }, retried = false): Promise<{ ok: boolean; status: number; data: any }> {
  const r = await fetch("api/edit", { method: "POST", headers: { "content-type": "application/json", "x-abx-token": state.token }, body: JSON.stringify(body) });
  const data = await r.json().catch(() => ({ error: `HTTP ${r.status}` }));
  // abx web restarted between two polls (a new build): its token is new; fetch it and try once more
  if (data?.code === "bad_token" && !retried) {
    await loadToken();
    if (state.token) return post(body, true);
  }
  return { ok: r.ok && !data.error, status: r.status, data };
}

const byId = new Map<string, Message>();
let loadedDay = false;

function mergeMessages(list: Message[]): Message[] {
  const added: Message[] = [];
  const cutoff = Date.now() - DAY_MS;
  for (const m of list) {
    // the latest-200 poll can reach past 24 h on a quiet instance: those are not new
    if (m.created_at < cutoff) continue;
    if (!byId.has(m.id)) added.push(m);
    byId.set(m.id, m);
  }
  for (const [id, m] of byId) if (m.created_at < cutoff) byId.delete(id);
  state.log = [...byId.values()].sort((a, b) => a.created_at - b.created_at);
  return added;
}

/** A thread may be older than the 24 h window: fetch it whole. */
export async function loadThread(thread: string): Promise<Message[]> {
  const j = await getJson<{ messages: Message[] }>(`api/log?thread=${encodeURIComponent(thread)}`);
  return j.messages ?? [];
}

let wideLoading = false;
/** Traffic over a longer window (0: all time), refreshed at most every 10 s. */
export async function loadTraffic(span: number): Promise<void> {
  if (wideLoading || (state.wide?.span === span && Date.now() - state.wide.at < 10000)) return;
  wideLoading = true;
  try {
    const j = await getJson<{ traffic: Traffic[]; past?: Past[] }>(`api/traffic?since=${span ? Date.now() - span : 0}`);
    state.wide = { span, traffic: j.traffic ?? [], past: j.past ?? [], at: Date.now() };
    emit();
  } catch {
    /* older daemon: the graph keeps the 24 h it has */
  } finally {
    wideLoading = false;
  }
}

let pastAt = 0;
/** The latest past conversations (refreshed at most every 10 s). */
export async function loadPast(): Promise<void> {
  if (Date.now() - pastAt < 10000) return;
  pastAt = Date.now();
  try {
    state.past = (await getJson<{ past: Past[] }>("api/past?limit=500")).past ?? [];
    emit();
  } catch {
    /* older daemon or abx web: no past sessions */
    state.past = [];
  }
}

let statusLoadedAt = 0;
/** Status changes since a time (refreshed at most every 10 s). */
export async function loadStatusLog(force = false): Promise<void> {
  if (!force && Date.now() - statusLoadedAt < 10000) return;
  statusLoadedAt = Date.now();
  try {
    const j = await getJson<{ audit: AuditRow[] }>(`api/audit?since=${Date.now() - DAY_MS}&events=status`);
    state.statusLog = (j.audit ?? []).filter((a) => a.event === "status");
  } catch {
    /* older daemon: no history */
  }
}

let systemAt = 0, systemLoading = false;
/** The process report: every 20 s for the header's warning, at once and often for the System tab. */
export async function loadSystem(force = false): Promise<void> {
  if (systemLoading || (!force && Date.now() - systemAt < 20000)) return;
  systemLoading = true;
  systemAt = Date.now();
  try {
    state.system = await getJson<System>("api/system");
    state.systemError = "";
  } catch (e: any) {
    // abx web itself is older or away: the connection banner covers the second case
    state.systemError = e?.message ?? String(e);
  } finally {
    systemLoading = false;
  }
  emit();
}

/** What is behind the build on disk, in a few words; "" when all is current. */
export function buildWarning(): string {
  const s = state.system;
  if (!s) return "";
  const out: string[] = [];
  const d = s.daemon, w = s.web;
  if (d && (d.old || d.stale || (d.build !== "source" && w.build !== "source" && d.build !== w.build && !w.stale))) out.push("the daemon runs an older build than this page: some edits may fail" + (d.auto_restart && d.stale ? " until it restarts itself" : " (abx daemon restart)"));
  if (w.stale) out.push("this monitor runs an older build than the one on disk: restart abx web");
  return out.join("; ");
}

export async function tick(): Promise<void> {
  void loadSystem();
  try {
    const first = !loadedDay;
    const [v, l] = await Promise.all([
      getJson<View>("api/view"),
      getJson<{ messages: Message[] }>(first ? `api/log?since=${Date.now() - DAY_MS}&limit=3000` : "api/log?limit=200"),
    ]);
    state.view = v;
    setProjectStyles(v.graph.projects);
    const added = mergeMessages(l.messages ?? []);
    state.fresh = first ? [] : added;
    loadedDay = true;
    state.error = "";
    state.lastOk = Date.now();
    state.failures = 0;
  } catch (e: any) {
    state.error = e?.message ?? String(e);
    state.failures++;
  }
  emit();
}

let timer = 0;
let tokenLoaded = false;
async function loadToken(): Promise<void> {
  try {
    const t = await getJson<{ token: string; remote?: boolean }>("api/token");
    state.token = t.token ?? "";
    state.remote = !!t.remote;
    tokenLoaded = true;
  } catch {
    /* abx web is unreachable: keep the token we had and try again next time */
  }
}
/** One poll, then the next one: every POLL_MS, backing off while the daemon is unreachable. */
let inFlight = false;
async function loop(): Promise<void> {
  if (inFlight) return; // a poll is running: it schedules the next one
  clearTimeout(timer);
  if (state.paused) return;
  inFlight = true;
  try {
    if (!tokenLoaded) await loadToken();
    await tick();
  } finally {
    inFlight = false;
  }
  // abx web may have restarted meanwhile, with a new token: fetch it again once it answers
  if (state.failures) tokenLoaded = false;
  const wait = state.failures ? Math.min(MAX_BACKOFF_MS, POLL_MS * 2 ** Math.min(state.failures, 4)) : POLL_MS;
  state.nextTry = Date.now() + wait;
  if (!state.paused) timer = window.setTimeout(loop, wait);
}
/** Try again now (the "retry" button, or the page becoming visible). */
export const retryNow = () => void loop();

export async function boot(): Promise<void> {
  document.addEventListener("visibilitychange", () => {
    state.paused = document.hidden;
    if (state.paused) clearTimeout(timer);
    else void loop();
    emit();
  });
  await loop();
}

// ---- derived facts used by several views ----
export interface Activity { sent: number; recv: number; last: number; open: number }
/** Per address: messages sent and received in 24 h, the last one, open requests waiting on it. */
export function activity(): Map<string, Activity> {
  const m = new Map<string, Activity>();
  const get = (a: string) => m.get(a) ?? (m.set(a, { sent: 0, recv: 0, last: 0, open: 0 }), m.get(a)!);
  for (const x of state.log) {
    get(x.from_addr).sent++;
    get(x.to_addr).recv++;
    get(x.from_addr).last = Math.max(get(x.from_addr).last, x.created_at);
    get(x.to_addr).last = Math.max(get(x.to_addr).last, x.created_at);
  }
  for (const w of state.view?.waits ?? []) get(w.to).open++;
  return m;
}

/** Every project name the page knows: declared, upstream-only, linked, or with sessions. */
export function projectNames(v: View): string[] {
  const names = new Set(Object.keys(v.graph.projects));
  for (const p of Object.values(v.graph.projects)) for (const u of p.upstream) names.add(u);
  for (const l of v.graph.links) { names.add(l.a); names.add(l.b); }
  for (const s of v.sessions) names.add(s.project);
  return [...names].sort((a, b) => a.localeCompare(b));
}

// ---- asks: what sessions need from the user ----
let asksFor: View | null = null;
let asksBy = new Map<string, Ask[]>();
/** Open asks, blocking ones first, then oldest first. */
export function openAsks(): Ask[] {
  return (state.view?.asks ?? []).filter((a) => a.state === "open").sort((a, b) => Number(b.blocking) - Number(a.blocking) || a.created_at - b.created_at);
}
/** A session's open asks (cached per snapshot: the graph asks for every card). */
export function asksOf(addr: string): Ask[] {
  if (asksFor !== state.view) {
    asksFor = state.view;
    asksBy = new Map();
    for (const a of openAsks()) asksBy.set(a.from_addr, [...(asksBy.get(a.from_addr) ?? []), a]);
  }
  return asksBy.get(addr) ?? [];
}
