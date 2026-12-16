/**
 * Layers for the graph tab: which row (or column) each project belongs to.
 * Pure functions, no DOM, so `bun test` covers them.
 *
 * A project sits one layer after its deepest upstream. Dependencies that close
 * a circle cannot all point the same way: inside each circle the projects are
 * ordered by how upstream they look (more downstreams than upstreams first),
 * and the dependencies that go against that order are reported as `back`.
 * Projects with links only take the layer of the project they are linked with;
 * projects with no relation at all go to one last layer (`loose`).
 */
export type Dep = readonly [up: string, down: string];
export type Link = readonly [a: string, b: string];

export interface Layering {
  /** Layer per project: 0 is the most upstream. Loose projects get `count`. */
  layer: Map<string, number>;
  /** Number of dependency layers (0 when nothing depends on anything). */
  count: number;
  /** Projects with no relation to a layered project. */
  loose: Set<string>;
  /** Groups of projects that depend on each other in a circle. */
  cycles: string[][];
  /** Dependencies inside a circle, as `depKey(up, down)`. */
  cyclic: Set<string>;
  /** The cyclic dependencies drawn against the flow. */
  back: Set<string>;
}

export const depKey = (up: string, down: string) => up + "\u0000" + down;

export function layerProjects(names: Iterable<string>, deps: Iterable<Dep>, links: Iterable<Link> = []): Layering {
  const all = [...new Set(names)].sort();
  const known = new Set(all);
  const downs = new Map<string, string[]>(all.map((n) => [n, []]));
  const ups = new Map<string, string[]>(all.map((n) => [n, []]));
  const seen = new Set<string>();
  for (const [u, d] of deps) {
    if (u === d || !known.has(u) || !known.has(d) || seen.has(depKey(u, d))) continue;
    seen.add(depKey(u, d));
    downs.get(u)!.push(d);
    ups.get(d)!.push(u);
  }
  for (const l of downs.values()) l.sort();

  // strongly connected components (Tarjan, with an explicit stack: no recursion limit)
  const index = new Map<string, number>(), low = new Map<string, number>(), comp = new Map<string, number>();
  const stack: string[] = [], onStack = new Set<string>();
  const comps: string[][] = [];
  let next = 0;
  for (const root of all) {
    if (index.has(root)) continue;
    const work: { v: string; i: number }[] = [{ v: root, i: 0 }];
    while (work.length) {
      const f = work[work.length - 1]!;
      if (f.i === 0) { index.set(f.v, next); low.set(f.v, next); next++; stack.push(f.v); onStack.add(f.v); }
      const out = downs.get(f.v)!;
      if (f.i < out.length) {
        const w = out[f.i++]!;
        if (!index.has(w)) work.push({ v: w, i: 0 });
        else if (onStack.has(w)) low.set(f.v, Math.min(low.get(f.v)!, index.get(w)!));
        continue;
      }
      if (low.get(f.v) === index.get(f.v)) {
        const c: string[] = [];
        for (;;) {
          const w = stack.pop()!;
          onStack.delete(w);
          comp.set(w, comps.length);
          c.push(w);
          if (w === f.v) break;
        }
        comps.push(c.sort());
      }
      work.pop();
      const parent = work[work.length - 1];
      if (parent) low.set(parent.v, Math.min(low.get(parent.v)!, low.get(f.v)!));
    }
  }

  // inside a circle: the more upstream-looking project first; edges against that order are "back"
  const rank = new Map<string, number>();
  const cycles: string[][] = [];
  for (const c of comps) {
    if (c.length < 2) continue;
    const score = (n: string) => downs.get(n)!.length - ups.get(n)!.length;
    const ordered = [...c].sort((a, b) => score(b) - score(a) || a.localeCompare(b));
    ordered.forEach((n, i) => rank.set(n, i));
    cycles.push(ordered);
  }
  const cyclic = new Set<string>(), back = new Set<string>();
  for (const [u, list] of downs) for (const d of list) {
    if (comp.get(u) !== comp.get(d)) continue;
    cyclic.add(depKey(u, d));
    if (rank.get(u)! > rank.get(d)!) back.add(depKey(u, d));
  }

  // longest path over the dependencies that are left (no circle remains)
  const layer = new Map<string, number>();
  const chained = all.filter((n) => downs.get(n)!.length || ups.get(n)!.length);
  const depth = (n: string): number => {
    const known = layer.get(n);
    if (known !== undefined) return known;
    let d = 0;
    for (const u of ups.get(n)!) if (!back.has(depKey(u, n))) d = Math.max(d, depth(u) + 1);
    layer.set(n, d);
    return d;
  };
  for (const n of chained) depth(n);
  const count = chained.length ? Math.max(...chained.map((n) => layer.get(n)!)) + 1 : 0;

  // linked projects sit beside the project they are linked with
  const near = new Map<string, string[]>();
  for (const [a, b] of links) {
    if (a === b || !known.has(a) || !known.has(b)) continue;
    near.set(a, [...(near.get(a) ?? []), b]);
    near.set(b, [...(near.get(b) ?? []), a]);
  }
  for (let changed = true; changed; ) {
    changed = false;
    for (const n of all) {
      if (layer.has(n)) continue;
      const ls = (near.get(n) ?? []).filter((m) => layer.has(m)).map((m) => layer.get(m)!);
      if (ls.length) { layer.set(n, Math.min(...ls)); changed = true; }
    }
  }
  const loose = new Set(all.filter((n) => !layer.has(n)));
  for (const n of loose) layer.set(n, count);
  return { layer, count, loose, cycles, cyclic, back };
}

/**
 * A starting order inside each layer that keeps related projects close
 * (a few barycentre sweeps). Returns a position per project, centred on 0:
 * -1, 0, 1 for three projects in one layer.
 */
export function orderInLayers(L: Layering, deps: Iterable<Dep>, links: Iterable<Link> = []): Map<string, number> {
  const rows = new Map<number, string[]>();
  for (const [n, l] of L.layer) rows.set(l, [...(rows.get(l) ?? []), n]);
  for (const r of rows.values()) r.sort();
  const near = new Map<string, string[]>();
  const join = (a: string, b: string) => {
    if (a === b || !L.layer.has(a) || !L.layer.has(b)) return;
    near.set(a, [...(near.get(a) ?? []), b]);
    near.set(b, [...(near.get(b) ?? []), a]);
  };
  for (const [u, d] of deps) join(u, d);
  for (const [a, b] of links) join(a, b);
  const pos = new Map<string, number>();
  const place = (r: string[]) => r.forEach((n, i) => pos.set(n, i - (r.length - 1) / 2));
  const keys = [...rows.keys()].sort((a, b) => a - b);
  for (const k of keys) place(rows.get(k)!);
  for (let sweep = 0; sweep < 6; sweep++) {
    for (const k of sweep % 2 ? [...keys].reverse() : keys) {
      const r = rows.get(k)!;
      const want = new Map(r.map((n) => {
        const others = (near.get(n) ?? []).filter((m) => L.layer.get(m) !== k);
        return [n, others.length ? others.reduce((s, m) => s + pos.get(m)!, 0) / others.length : pos.get(n)!];
      }));
      r.sort((a, b) => want.get(a)! - want.get(b)! || a.localeCompare(b));
      place(r);
    }
  }
  return pos;
}
