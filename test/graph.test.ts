import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyProjectOp,
  decide,
  deriveProject,
  downstreamOf,
  findWaitCycle,
  judgeAgentRelation,
  loadGraph,
  parseGraph,
  parseProjectOp,
  projectForPath,
  reachableProjects,
  DEFAULT_GRAPH_YAML,
} from "../src/graph.ts";
import { renderContext, renderDependencyTree, renderDot, renderGraphText, renderMatrix, renderMermaid, type ViewData } from "../src/graph-render.ts";
import { mergeFlows, parseTeamOp, patternFlows } from "../src/team.ts";

const YAML_TEXT = `
projects:
  app:
    path: ~/dev/app
    upstream: [api]
  admin:
    path: /srv/admin
    upstream: [api]
  api:
    path: ~/dev/api
    upstream: [shared]
  shared:
    path: ~/dev/shared
  docs: {}
links:
  - docs <-> app
`;

describe("project graph policy", () => {
  const g = parseGraph(YAML_TEXT);

  test("parses without errors", () => {
    expect(g.errors).toEqual([]);
    expect(g.warnings).toEqual([]);
    expect(Object.keys(g.projects).sort()).toEqual(["admin", "api", "app", "docs", "shared"]);
    expect(g.projects.app!.path).toBe(join(homedir(), "dev/app"));
  });

  test("same project: always allowed", () => {
    expect(decide(g, "app/a", "app/b")).toMatchObject({ allowed: true, relation: "same-project" });
    expect(decide(g, "nowhere/a", "nowhere/b").allowed).toBe(true);
  });

  test("along a dependency edge, both directions", () => {
    expect(decide(g, "app/x", "api/y")).toMatchObject({ allowed: true, relation: "upstream" });
    expect(decide(g, "api/y", "app/x")).toMatchObject({ allowed: true, relation: "downstream" });
  });

  test("siblings sharing an upstream cannot talk directly", () => {
    expect(decide(g, "app/x", "admin/y").allowed).toBe(false);
  });

  test("no transitive reach", () => {
    expect(decide(g, "app/x", "shared/z").allowed).toBe(false);
  });

  test("links are two-way", () => {
    expect(decide(g, "docs/d", "app/x")).toMatchObject({ allowed: true, relation: "link" });
    expect(decide(g, "app/x", "docs/d").allowed).toBe(true);
  });

  test("human is always reachable, self is not", () => {
    expect(decide(g, "shared/z", "human").allowed).toBe(true);
    expect(decide(g, "human", "admin/y").allowed).toBe(true);
    expect(decide(g, "app/a", "app/a").allowed).toBe(false);
  });

  test("cross_project: open", () => {
    const o = parseGraph(`cross_project: open\n`);
    expect(decide(o, "a/x", "b/y")).toMatchObject({ allowed: true, relation: "open" });
  });

  test("no file: same project only", () => {
    const empty = loadGraph("/nonexistent/projects.yaml");
    expect(decide(empty, "p/a", "p/b").allowed).toBe(true);
    expect(decide(empty, "p/a", "q/b").allowed).toBe(false);
  });

  test("reachable projects and downstream", () => {
    expect(downstreamOf(g, "api")).toEqual(["admin", "app"]);
    expect(reachableProjects(g, "app")).toEqual([
      { project: "api", relation: "upstream" },
      { project: "docs", relation: "link" },
    ]);
  });

  test("errors and warnings", () => {
    const bad = parseGraph(`cross_project: maybe\nprojects:\n  a:\n    upstream: [a]\nlinks:\n  - "x => y"\n`);
    expect(bad.errors.length).toBe(3);
    const warn = parseGraph(`projects:\n  a: { upstream: [b] }\n  b: { upstream: [a] }\n  c: { upstream: [ghost] }\n`);
    expect(warn.errors).toEqual([]);
    expect(warn.warnings.join(" ")).toContain("dependency cycle");
    expect(warn.warnings.join(" ")).toContain('"ghost" is not declared');
  });
});

describe("agent relation judging", () => {
  const g = parseGraph(YAML_TEXT);
  test("verdicts", () => {
    expect(judgeAgentRelation(g, "app", "api", "upstream").verdict).toBe("exists");
    expect(judgeAgentRelation(g, "app", "api", "downstream").verdict).toBe("propose");
    expect(judgeAgentRelation(g, "app", "admin", "link").verdict).toBe("apply");
    expect(judgeAgentRelation(g, "shared", "app", "upstream").verdict).toBe("propose"); // cycle
    expect(judgeAgentRelation(g, "newbie", "api", "upstream").verdict).toBe("apply");
    expect(judgeAgentRelation(parseGraph("agent_changes: propose"), "a", "b", "link").verdict).toBe("propose");
  });
});

describe("project identity", () => {
  const g = parseGraph(YAML_TEXT);
  test("declared path wins, longest match", () => {
    const g2 = parseGraph(`projects:\n  mono: { path: /w/mono }\n  web: { path: /w/mono/web }\n`);
    expect(projectForPath(g2, "/w/mono/web/src")).toBe("web");
    expect(projectForPath(g2, "/w/mono/lib")).toBe("mono");
    expect(projectForPath(g2, "/w/monolith")).toBeNull();
  });
  test("derivation order", () => {
    expect(deriveProject(g, { project: "Explicit Name", cwd: "/srv/admin" }).project).toBe("Explicit-Name");
    expect(deriveProject(g, { cwd: "/srv/admin/src" })).toEqual({ project: "admin", how: "declared path" });
    expect(deriveProject(g, { root: "/x/my repo", cwd: "/x/my repo/src" })).toEqual({ project: "my-repo", how: "repository folder", root: "/x/my repo" });
    expect(deriveProject(g, { cwd: "/tmp/scratch" }).project).toBe("scratch");
    expect(deriveProject(g, {}).project).toBe("default");
  });
});

describe("project graph editing", () => {
  test("ops keep comments, validate and are idempotent", () => {
    const dir = mkdtempSync(join(tmpdir(), "abx-graph-"));
    const file = join(dir, "projects.yaml");
    writeFileSync(file, DEFAULT_GRAPH_YAML);
    expect(applyProjectOp(file, { op: "add", project: "app", path: join(homedir(), "dev/app"), upstream: ["api"] })).toBe(true);
    expect(applyProjectOp(file, { op: "add", project: "app", path: "~/dev/app" })).toBe(false);
    expect(applyProjectOp(file, { op: "depend", project: "api", upstream: "shared" })).toBe(true);
    expect(applyProjectOp(file, { op: "depend", project: "api", upstream: "shared" })).toBe(false);
    expect(applyProjectOp(file, { op: "link", a: "docs", b: "app" })).toBe(true);
    let text = readFileSync(file, "utf8");
    expect(text).toContain("# ABX project graph");
    expect(text).toContain("path: ~/dev/app");
    expect(text).toContain("upstream: [ api ]");
    expect(text).toContain("docs <-> app");
    let g = loadGraph(file);
    expect(g.errors).toEqual([]);
    expect(decide(g, "app/a", "api/b").allowed).toBe(true);
    expect(decide(g, "api/b", "shared/c").allowed).toBe(true);
    expect(decide(g, "docs/d", "app/a").allowed).toBe(true);

    expect(applyProjectOp(file, { op: "undepend", project: "app", upstream: "api" })).toBe(true);
    expect(applyProjectOp(file, { op: "unlink", a: "app", b: "docs" })).toBe(true);
    g = loadGraph(file);
    expect(decide(g, "app/a", "api/b").allowed).toBe(false);
    expect(decide(g, "docs/d", "app/a").allowed).toBe(false);

    expect(applyProjectOp(file, { op: "remove", project: "shared" })).toBe(true);
    g = loadGraph(file);
    expect(g.projects.api!.upstream).toEqual([]);
    expect(() => applyProjectOp(file, { op: "depend", project: "a", upstream: "a" })).toThrow();
    expect(() => applyProjectOp(file, { op: "add", project: "bad name" })).toThrow();

    // how monitors show a project: the name stays the identity
    expect(applyProjectOp(file, parseProjectOp({ op: "style", project: "app", label: "  Store   front ", hue: 210 }))).toBe(true);
    expect(applyProjectOp(file, { op: "style", project: "app", label: "Store front" })).toBe(false);
    g = loadGraph(file);
    expect(g.projects.app).toMatchObject({ label: "Store front", hue: 210, path: join(homedir(), "dev/app") });
    expect(readFileSync(file, "utf8")).toContain("# ABX project graph");
    expect(applyProjectOp(file, parseProjectOp({ op: "style", project: "app", label: "", hue: null }))).toBe(true);
    g = loadGraph(file);
    expect(g.projects.app!.label).toBeUndefined();
    expect(g.projects.app!.hue).toBeUndefined();
    expect(() => parseProjectOp({ op: "style", project: "app", hue: 400 })).toThrow();
    expect(() => parseProjectOp({ op: "style", project: "app", label: "x".repeat(41) })).toThrow();
    rmSync(dir, { recursive: true, force: true });
  });

  test("op parsing", () => {
    expect(parseProjectOp({ op: "depend", project: "a", upstream: "b" })).toEqual({ op: "depend", project: "a", upstream: "b" });
    expect(() => parseProjectOp({ op: "explode" })).toThrow();
    expect(() => parseProjectOp({ op: "link", a: "x" })).toThrow();
  });
});

describe("team topology", () => {
  test("hub and chain patterns", () => {
    const hub = patternFlows("p", { kind: "hub", hub: "rev" }, ["rev", "w1", "w2"]);
    expect(hub.map((f) => `${f.from}>${f.to}`)).toEqual(["w1>rev", "w2>rev"]);
    expect(patternFlows("p", { kind: "hub", hub: "rev", both: true }, ["rev", "w1"]).length).toBe(2);
    const chain = patternFlows("p", { kind: "chain", order: ["a", "b", "c"] }, []);
    expect(chain.map((f) => `${f.from}>${f.to}:${f.label}`)).toEqual(["a>b:hands off to", "b>c:hands off to"]);
    expect(patternFlows("p", { kind: "mesh" }, ["a", "b"])).toEqual([]);
  });
  test("explicit flows override pattern flows", () => {
    const merged = mergeFlows(
      [{ project: "p", from: "w1", to: "rev", label: "sends drafts to", source: "explicit" }],
      patternFlows("p", { kind: "hub", hub: "rev" }, ["rev", "w1", "w2"]),
    );
    expect(merged.map((f) => f.label)).toEqual(["sends drafts to", "reports to"]);
  });
  test("op parsing and limits", () => {
    expect(parseTeamOp({ op: "role", target: "a", role: "" })).toEqual({ op: "role", target: "a", role: null });
    expect(() => parseTeamOp({ op: "pattern", kind: "hub" })).toThrow();
    expect(() => parseTeamOp({ op: "pattern", kind: "chain", order: ["a"] })).toThrow();
    expect(() => parseTeamOp({ op: "focus", target: "a", focus: "x".repeat(500) })).toThrow();
  });
});

describe("wait-for cycles", () => {
  test("detects a cycle", () => {
    const waits = [
      { from: "a", to: "b" },
      { from: "b", to: "c" },
    ];
    expect(findWaitCycle(waits, "c", "a")).toEqual(["c", "a", "b", "c"]);
    expect(findWaitCycle(waits, "a", "c")).toBeNull();
    expect(findWaitCycle([], "a", "b")).toBeNull();
  });
});

describe("rendering", () => {
  const g = parseGraph(YAML_TEXT);
  const s = (project: string, name: string, extra: any = {}) => ({
    addr: `${project}/${name}`,
    name,
    project,
    harness: "claude-code",
    status: "idle",
    pane: "%1",
    push: false,
    unread: 0,
    role: null,
    focus: null,
    ...extra,
  });
  const v: ViewData = {
    graph: g,
    file: "/x/projects.yaml",
    sessions: [
      s("app", "rev", { role: "reviewer", focus: "integrating auth", status: "working", unread: 2, push: true }),
      s("app", "w1", { harness: "codex", role: "implementer" }),
      s("api", "svc"),
      s("admin", "adm"),
    ] as any,
    teams: [
      {
        project: "app",
        pattern: { kind: "hub", hub: "rev" },
        members: [],
        flows: patternFlows("app", { kind: "hub", hub: "rev" }, ["rev", "w1"]),
      },
    ],
    traffic: [{ from: "app/w1", to: "app/rev", requests: 0, replies: 2, notices: 1, last: 0 }],
    waits: [],
  };

  test("dependency tree", () => {
    const t = renderDependencyTree(g).join("\n");
    expect(t).toContain("shared");
    expect(t).toContain("└─▶ api");
    expect(t).toMatch(/├─▶ admin[\s\S]*└─▶ app/);
    expect(t).toContain("docs ⇄ app");
  });

  test("text view: both layers", () => {
    const t = renderGraphText(v, { color: false });
    expect(t).toContain("▌app");
    expect(t).toContain("upstream: api");
    expect(t).toContain("pattern: hub: everyone reports to rev");
    expect(t).toContain("focus: integrating auth");
    expect(t).toContain("w1 → rev (reports to, pattern)");
    expect(t).toContain("traffic (2h): w1 → rev 2 rep 1 note");
    expect(t).toContain("2 unread");
  });

  test("viewer annotations", () => {
    const t = renderGraphText(v, { color: false, viewer: "app/w1" });
    expect(t).toContain("w1 (you)");
    expect(t).toMatch(/adm .*you may not message/);
    expect(t).not.toMatch(/svc .*you may not message/);
  });

  test("matrix / dot / mermaid", () => {
    expect(renderMatrix(v)).toContain("✓");
    const dot = renderDot(v);
    expect(dot).toContain('"project:api" -> "project:app"');
    expect(dot).toContain('"app/w1" -> "app/rev" [label="reports to"');
    const mm = renderMermaid(v);
    expect(mm).toContain("==>|upstream of|");
    expect(mm).toContain("-->|reports to|");
  });

  test("agent context", () => {
    const t = renderContext({
      me: { ...v.sessions[1], role: "implementer", focus: null },
      project: { name: "app", path: "/x/app", declared: true },
      upstream: ["api"],
      downstream: [],
      links: ["docs"],
      cross_project: "dependencies",
      team: { pattern: v.teams[0]!.pattern, flows: v.teams[0]!.flows },
      teammates: [{ ...v.sessions[0], relation: "same-project" }],
      reachable: [{ ...v.sessions[2], relation: "upstream" }],
      unreachable: 1,
    });
    expect(t).toContain("You are app/w1 (role: implementer)");
    expect(t).toContain("Upstream: api");
    expect(t).toContain("Your results go to: rev (reports to)");
    expect(t).toContain("api/svc | claude-code | idle | upstream project");
    expect(t).toContain("1 session(s) in unrelated projects");
  });
});

describe("desks", () => {
  const g = parseGraph(`
projects:
  app: { upstream: [api] }
  api: {}
  other: {}
  bench: { desk: true }
  odd: { desk: maybe }
links:
  - bench <-> app
`);

  test("parse: desk: true marks a desk; anything else is ignored with a warning", () => {
    expect(g.projects.bench!.desk).toBe(true);
    expect(g.projects.app!.desk).toBeUndefined();
    expect(g.projects.odd!.desk).toBeUndefined();
    expect(g.warnings.some((w) => w.includes("projects.odd.desk"))).toBe(true);
  });

  test("a desk and every project may message each other, both ways; a link still wins", () => {
    expect(decide(g, "bench/cc", "other/x")).toMatchObject({ allowed: true, relation: "desk" });
    expect(decide(g, "other/x", "bench/cc")).toMatchObject({ allowed: true, relation: "desk" });
    expect(decide(g, "bench/cc", "other/x").rule).toContain("bench is a desk");
    expect(decide(g, "bench/cc", "app/x").relation).toBe("link");
    expect(decide(g, "other/x", "api/y").allowed).toBe(false);
  });

  test("agents need no link to a desk; dependencies are judged as usual", () => {
    expect(judgeAgentRelation(g, "other", "bench", "link").verdict).toBe("exists");
    expect(judgeAgentRelation(g, "bench", "other", "link").verdict).toBe("exists");
    expect(judgeAgentRelation(g, "other", "bench", "upstream").verdict).toBe("apply");
  });

  test("reach: a desk reaches every project; every project reaches the desks", () => {
    const fromDesk = reachableProjects(g, "bench");
    expect(fromDesk.find((r) => r.project === "other")?.relation).toBe("desk");
    expect(fromDesk.find((r) => r.project === "app")?.relation).toBe("link");
    expect(reachableProjects(g, "other")).toEqual([{ project: "bench", relation: "desk" }]);
  });

  test("the desk op sets and clears the flag", () => {
    const dir = mkdtempSync(join(tmpdir(), "abx-graph-"));
    const file = join(dir, "projects.yaml");
    try {
      writeFileSync(file, "projects:\n  bench: { label: WORKBENCH }\n");
      expect(applyProjectOp(file, parseProjectOp({ op: "desk", project: "bench" }))).toBe(true);
      expect(loadGraph(file).projects.bench).toMatchObject({ desk: true, label: "WORKBENCH" });
      expect(applyProjectOp(file, { op: "desk", project: "bench", on: true })).toBe(false);
      expect(applyProjectOp(file, parseProjectOp({ op: "desk", project: "bench", on: false }))).toBe(true);
      expect(loadGraph(file).projects.bench!.desk).toBeUndefined();
      expect(readFileSync(file, "utf8")).not.toContain("desk");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the dependency tree names the desks and leaves them out of 'no dependencies'", () => {
    const t = renderDependencyTree(g).join("\n");
    expect(t).toContain("desk: bench");
    expect(t).not.toMatch(/no dependencies:.*bench/);
  });
});
