/**
 * Projects tab: the project graph (layer 1) as cards you can edit, and a
 * matrix: one cell per pair, showing the relation and the traffic between
 * them; click a cell to relate or unrelate the pair. Proposals agents made
 * wait at the top for your decision.
 */
import { projChip, projectMenu, relationMenu, runEdit, sessionMenu, statusDot, toast } from "../common.ts";
import { projectNames, readOnly, select, state } from "../store.ts";
import type { View, ViewModule } from "../types.ts";
import { describeOp, esc, homeTilde, hhmmss, projOf, setHtml, shortName } from "../util.ts";

let root: HTMLElement;
let query = "";
/** The project picked in each card's "add" picker, kept across re-renders. */
const picks = new Map<string, string>();

/** Messages between two projects in 24 h (either direction). */
function pairTraffic(): Map<string, number> {
  const m = new Map<string, number>();
  for (const x of state.log) {
    const a = projOf(x.from_addr), b = projOf(x.to_addr);
    if (!a || !b || a === b) continue;
    const k = [a, b].sort().join("\u0000");
    m.set(k, (m.get(k) ?? 0) + 1);
  }
  return m;
}

function relations(v: View, p: string) {
  const g = v.graph;
  const ups = g.projects[p]?.upstream ?? [];
  const downs = Object.values(g.projects).filter((q) => q.upstream.includes(p)).map((q) => q.name);
  const links = g.links.filter((l) => l.a === p || l.b === p).map((l) => (l.a === p ? l.b : l.a));
  return { ups, downs, links };
}

function card(v: View, p: string, all: string[]): string {
  const spec = v.graph.projects[p];
  const { ups, downs, links } = relations(v, p);
  const live = v.sessions.filter((s) => s.project === p);
  const ro = readOnly();
  const chip = (x: string, edit: string) => `<span class="relchip">${projChip(x)}${ro ? "" : `<button data-rm='${esc(edit)}' title="remove this relation">✕</button>`}</span>`;
  const rel = (label: string, xs: string[], mk: (x: string) => object) =>
    `<span>${label}</span><span class="relchips">${xs.map((x) => chip(x, JSON.stringify(mk(x)))).join("") || `<span class="faint">—</span>`}</span>`;
  const others = all.filter((x) => x !== p && !ups.includes(x) && !downs.includes(x) && !links.includes(x));
  const sel = state.selected?.kind === "project" && state.selected.name === p;
  return `<div class="pcard${sel ? " sel" : ""}" data-proj="${esc(p)}">
    <div class="ph">${projChip(p)}<span class="full">${esc(p)}</span>${spec?.desk ? `<span class="tag desk" title="a central desk: it talks with every project, without dependencies or links">desk</span>` : ""}${spec ? "" : `<span class="tag" title="has sessions or relations, but no entry in projects.yaml">not declared</span>`}<span style="flex:1"></span>
      <span class="faint">${live.length} live</span><button class="ghost" data-pmenu="${esc(p)}" title="more actions">⋯</button></div>
    <div class="path">${esc(spec?.path ? homeTilde(spec.path) : "no path")}</div>
    <div class="rels">
      ${rel("uses", ups, (x) => ({ op: "undepend", project: p, upstream: x }))}
      ${rel("used by", downs, (x) => ({ op: "undepend", project: x, upstream: p }))}
      ${rel("linked with", links, (x) => ({ op: "unlink", a: p, b: x }))}
      ${!ro && others.length ? `<span>add</span><span class="relchips"><select data-target>${others.map((x) => `<option value="${esc(x)}">${esc(x)}</option>`).join("")}</select>
        <button data-add="depend" title="${esc(p)} uses it (it becomes upstream)">uses</button><button data-add="used" title="it uses ${esc(p)}">used by</button><button data-add="link" title="may talk, no dependency">link</button></span>` : ""}
    </div>
    ${live.length ? `<div class="sesschips">${live.map((s) => `<span class="sesschip" tabindex="0" role="button" data-addr="${esc(s.addr)}" title="${esc(s.addr)} · ${esc(s.status)}">${statusDot(s)}${esc(s.title || s.name)}</span>`).join("")}</div>` : ""}
  </div>`;
}

function matrix(v: View, names: string[]): string {
  const g = v.graph;
  const traffic = pairTraffic();
  const max = Math.max(1, ...traffic.values());
  const sel = state.selected?.kind === "project" ? state.selected.name : null;
  const head = `<tr><th></th>${names.map((c) => `<th class="col" title="${esc(c)}"><div>${esc(shortName(c))}</div></th>`).join("")}</tr>`;
  const body = names.map((r) => `<tr><th class="rowh${r === sel ? " rowsel" : ""}" title="${esc(r)}">${esc(shortName(r))}</th>${names.map((c) => {
    if (r === c) return `<td class="self"></td>`;
    const uses = (g.projects[r]?.upstream ?? []).includes(c);
    const used = (g.projects[c]?.upstream ?? []).includes(r);
    const link = g.links.some((l) => (l.a === r && l.b === c) || (l.a === c && l.b === r));
    const n = traffic.get([r, c].sort().join("\u0000")) ?? 0;
    const desk = !uses && !used && !link && (!!g.projects[r]?.desk || !!g.projects[c]?.desk);
    const sym = uses ? "●" : used ? "○" : link ? "⇄" : desk ? "◇" : "";
    const cls = uses ? "uses" : used ? "used" : link ? "link" : desk ? "desk" : "";
    const bg = n ? `background:color-mix(in srgb, var(--talk) ${Math.round(12 + (50 * n) / max)}%, transparent)` : "";
    const tip = `${r} × ${c}\n${uses ? `${r} uses ${c}` : used ? `${c} uses ${r}` : link ? "linked" : desk ? `${g.projects[r]?.desk ? r : c} is a desk: they may talk` : "no relation: sessions may not talk (unless cross_project is open)"}${n ? `\n${n} message(s) in 24 h` : ""}\n(click to change)`;
    return `<td class="${cls}${r === sel ? " rowsel" : ""}" data-r="${esc(r)}" data-c="${esc(c)}" style="${bg}" title="${esc(tip)}">${sym}</td>`;
  }).join("")}</tr>`).join("");
  return `<h3>Relation matrix <span class="n">row × column</span></h3><table class="matrix">${head}${body}</table>
    <div class="mlegend">● row uses column (column is upstream) · ○ column uses row · ⇄ linked<br>
    purple: messages between the two in 24 h · click a cell to add or remove a relation<br>
    cross-project rule: <b>${esc(g.cross_project)}</b>${g.cross_project === "dependencies" ? " (sessions talk across a relation, both ways)" : ""}</div>`;
}

function render() {
  const v = state.view;
  if (!v) return;
  const names = projectNames(v);
  const q = query.trim().toLowerCase();
  const shown = names.filter((p) => !q || p.toLowerCase().includes(q) || (v.graph.projects[p]?.path ?? "").toLowerCase().includes(q));
  const props = v.proposals ?? [];
  const ro = readOnly();
  setHtml(root.querySelector(".props")!, props.map((p) => `<div class="proposal"><div><b>${esc(p.from_addr)}</b> proposes: ${esc(describeOp(p.change))} <span class="faint">${hhmmss(p.created_at)}</span></div>
    ${p.reason ? `<div class="dim">${esc(p.reason)}</div>` : ""}<div class="actions">${ro ? `<code>abx project approve ${esc(p.id)}</code>` : `<button data-decide="${esc(p.id)}" data-ok="1">approve</button><button class="danger" data-decide="${esc(p.id)}">reject</button>`}</div></div>`).join(""));
  const cards = root.querySelector(".cards")!;
  // a picker in use must not be reset under the user's hand
  if (!(document.activeElement instanceof HTMLSelectElement && cards.contains(document.activeElement))) {
    setHtml(cards, shown.map((p) => card(v, p, names)).join("") || `<div class="empty">no projects match</div>`);
    for (const sel of cards.querySelectorAll<HTMLSelectElement>("select[data-target]")) {
      const want = picks.get(sel.closest<HTMLElement>(".pcard")!.dataset.proj!);
      if (want && [...sel.options].some((o) => o.value === want)) sel.value = want;
    }
  }
  setHtml(root.querySelector(".matrix-box")!, matrix(v, names));
  (root.querySelector(".addproj") as HTMLElement).hidden = ro;
}

export const projectsView: ViewModule = {
  id: "projects",
  label: "Projects",
  hint: "project relations: edit them as cards or in the matrix",
  mount(el) {
    root = el;
    el.innerHTML = `<div class="page">
      <div class="props"></div>
      <div class="toolbar"><input type="search" placeholder="filter projects" aria-label="filter projects">
        <span class="addproj toolbar"><input type="text" class="pname" placeholder="new project name" size="18" aria-label="new project name"><input type="text" class="ppath" placeholder="path (optional)" size="28" aria-label="path of the new project (optional)"><button data-newproj>Declare project</button></span></div>
      <div class="proj-wrap"><div class="cards"></div><div class="matrix-box"></div></div></div>`;
    const input = el.querySelector("input[type=search]") as HTMLInputElement;
    input.addEventListener("input", () => { query = input.value; render(); });
    el.addEventListener("change", (e) => {
      const sel = e.target as HTMLElement;
      if (sel instanceof HTMLSelectElement && sel.dataset.target !== undefined) picks.set(sel.closest<HTMLElement>(".pcard")!.dataset.proj!, sel.value);
    });
    el.addEventListener("click", (e) => {
      const t = e.target as HTMLElement;
      const b = t.closest("button");
      const cardEl = t.closest<HTMLElement>(".pcard");
      if (b?.dataset.decide) return void runEdit({ kind: "decide", id: b.dataset.decide, approve: !!b.dataset.ok });
      if (b?.dataset.rm) return void runEdit({ kind: "project", change: JSON.parse(b.dataset.rm) });
      if (b?.dataset.pmenu) return projectMenu(e as MouseEvent, b.dataset.pmenu);
      if (b?.dataset.newproj !== undefined && b) {
        const name = (el.querySelector(".pname") as HTMLInputElement).value.trim();
        const path = (el.querySelector(".ppath") as HTMLInputElement).value.trim();
        if (!name) return toast("give the project a name", true);
        return void runEdit({ kind: "project", change: { op: "add", project: name, ...(path ? { path } : {}) } });
      }
      if (b?.dataset.add && cardEl) {
        const p = cardEl.dataset.proj!;
        const x = (cardEl.querySelector("select[data-target]") as HTMLSelectElement).value;
        const change = b.dataset.add === "depend" ? { op: "depend", project: p, upstream: x } : b.dataset.add === "used" ? { op: "depend", project: x, upstream: p } : { op: "link", a: p, b: x };
        return void runEdit({ kind: "project", change });
      }
      const chip = t.closest<HTMLElement>(".sesschip");
      if (chip) return select({ kind: "session", addr: chip.dataset.addr! });
      const td = t.closest<HTMLElement>("td[data-r]");
      if (td) return relationMenu(e as MouseEvent, td.dataset.r!, td.dataset.c!);
      if (cardEl && !t.closest("select")) {
        const sel = state.selected;
        select(sel?.kind === "project" && sel.name === cardEl.dataset.proj ? null : { kind: "project", name: cardEl.dataset.proj! });
      }
    });
    el.addEventListener("contextmenu", (e) => {
      const t = e.target as HTMLElement;
      const chip = t.closest<HTMLElement>(".sesschip");
      const s = chip && state.view?.sessions.find((x) => x.addr === chip.dataset.addr);
      if (s) { e.preventDefault(); return sessionMenu(e, s); }
      const cardEl = t.closest<HTMLElement>(".pcard");
      if (cardEl) { e.preventDefault(); projectMenu(e, cardEl.dataset.proj!); }
    });
  },
  render,
  show() {
    const sel = state.selected;
    if (sel?.kind === "project") requestAnimationFrame(() => root.querySelector(`.pcard[data-proj="${CSS.escape(sel.name)}"]`)?.scrollIntoView({ block: "center" }));
  },
};
