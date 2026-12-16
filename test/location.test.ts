import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyProjectOp, deriveProject, loadGraph, parseGraph } from "../src/graph.ts";
import { locate, parseProjectFile, PROJECT_FILE, PROJECT_FILE_TEMPLATE } from "../src/location.ts";
import { Broker } from "../src/daemon/broker.ts";
import { planSpawn } from "../src/spawn.ts";
import { hasTmux } from "../src/tmux.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "abx-loc-")));
afterAll(() => rmSync(base, { recursive: true, force: true }));

const git = (cwd: string, ...args: string[]) => {
  const p = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
  if (p.exitCode !== 0) throw new Error(p.stderr.toString());
};

// a repository "my-app" with a linked worktree far away from it
const repo = join(base, "src", "my-app");
const wt = join(base, "worktrees", "my-app", "feature-x");
mkdirSync(join(repo, "lib"), { recursive: true });
writeFileSync(join(repo, "README"), "x");
git(repo, "init", "-q");
git(repo, "add", ".");
git(repo, "commit", "-qm", "init");
mkdirSync(join(base, "worktrees", "my-app"), { recursive: true });
git(repo, "worktree", "add", "-q", wt);
mkdirSync(join(wt, "lib"), { recursive: true });

describe("worktrees", () => {
  test("a worktree belongs to its main checkout", () => {
    const loc = locate(join(wt, "lib"));
    expect(loc.root).toBe(repo);
    expect(loc.worktree).toBe(wt);
    expect(loc.mainDir).toBe(join(repo, "lib"));
    expect(locate(repo).worktree).toBeNull();
  });
  test("its sessions get the main checkout's project", () => {
    const g = parseGraph("projects: {}\n");
    expect(deriveProject(g, { cwd: wt })).toMatchObject({ project: "my-app", how: "repository folder", root: repo });
    const declared = parseGraph(`projects:\n  app:\n    path: ${repo}\n`);
    expect(deriveProject(declared, { cwd: join(wt, "lib") }).project).toBe("app");
  });
});

describe(".abx-project", () => {
  test("parse: fields, bad values", () => {
    const pf = parseProjectFile("name: app\nlabel: '  My   App '\nhue: 400\ndesk: yes\nspawn:\n  tmux_session: work\n  harness: codex\n  foo: 1\nzzz: 1\n", "/f", "/d");
    expect(pf).toMatchObject({ name: "app", label: "My App", spawn: { tmux_session: "work", harness: "codex" }, errors: [] });
    expect(pf.hue).toBeUndefined();
    expect(pf.warnings.length).toBe(4);
    expect(parseProjectFile("name: 'bad name'\n", "/f", "/d").errors.length).toBe(1);
  });
  test("the template parses back", () => {
    const pf = parseProjectFile(PROJECT_FILE_TEMPLATE({ name: "app", label: 'He said "hi"', hue: 20, session: "a.b" }), "/f", "/d");
    expect(pf).toMatchObject({ name: "app", label: 'He said "hi"', hue: 20, spawn: { tmux_session: "a.b" }, errors: [], warnings: [] });
    expect(parseProjectFile(PROJECT_FILE_TEMPLATE({ name: "app" }), "/f", "/d")).toMatchObject({ name: "app", spawn: {}, errors: [], warnings: [] });
  });
  test("it names the project; a deeper declared path still wins", () => {
    const dir = join(base, "plain", "proj");
    mkdirSync(join(dir, "sub", "deep"), { recursive: true });
    writeFileSync(join(dir, PROJECT_FILE), "name: short\n");
    const g = parseGraph(`projects:\n  long-name:\n    path: ${dir}\n  inner:\n    path: ${join(dir, "sub")}\n`);
    expect(deriveProject(g, { cwd: dir })).toMatchObject({ project: "short", how: PROJECT_FILE });
    expect(deriveProject(g, { cwd: join(dir, "sub", "deep") }).project).toBe("inner");
    expect(deriveProject(g, { project: "explicit", cwd: dir }).project).toBe("explicit");
  });
  test("a worktree reads the main checkout's file first", () => {
    writeFileSync(join(repo, PROJECT_FILE), "name: app-main\n");
    writeFileSync(join(wt, PROJECT_FILE), "name: app-branch\n");
    const loc = locate(join(wt, "lib"));
    expect(loc.file).toMatchObject({ name: "app-main", dir: repo });
    rmSync(join(repo, PROJECT_FILE));
    expect(locate(join(wt, "lib")).file).toMatchObject({ name: "app-branch", dir: repo });
    rmSync(join(wt, PROJECT_FILE));
  });
});

describe("graph: rename", () => {
  test("entry, upstream lists and links follow; comments stay", () => {
    const f = join(base, "rename.yaml");
    writeFileSync(f, "# top\nprojects:\n  old: # keep me\n    path: /x\n  b:\n    upstream: [old, c]\n  c:\n    upstream: old\nlinks:\n  - old <-> c\n");
    expect(applyProjectOp(f, { op: "rename", project: "old", to: "new" })).toBe(true);
    const text = readFileSync(f, "utf8");
    expect(text).toContain("# keep me");
    const g = loadGraph(f);
    expect(g.projects.new!.path).toBe("/x");
    expect(g.projects.old).toBeUndefined();
    expect(g.projects.b!.upstream).toEqual(["new", "c"]);
    expect(g.projects.c!.upstream).toEqual(["new"]);
    expect(g.links.map((l) => l.raw)).toEqual(["new <-> c"]);
    expect(() => applyProjectOp(f, { op: "rename", project: "new", to: "c" })).toThrow(/already exists/);
    expect(() => applyProjectOp(f, { op: "rename", project: "nope", to: "z" })).toThrow(/no project/);
  });
});

describe("broker: a session in a folder with .abx-project", () => {
  test("registers the project, renames the one declared there, applies display fields", () => {
    const dir = join(base, "brk", "folder");
    mkdirSync(dir, { recursive: true });
    const d = mkdtempSync(join(tmpdir(), "abx-broker-"));
    const gf = join(d, "projects.yaml");
    writeFileSync(gf, `projects:\n  folder:\n    path: ${dir}\n  web:\n    upstream: [folder]\n`);
    const b = new Broker(join(d, "abx.db"), { graphFile: gf, tmux: false });
    try {
      writeFileSync(join(dir, PROJECT_FILE), "name: fold\nlabel: Folder\nhue: 30\n");
      const s = b.register({ name: "a", harness: "codex", cwd: dir });
      expect(s.project).toBe("fold");
      const g = b.graph();
      expect(g.projects.fold).toMatchObject({ path: dir, label: "Folder", hue: 30 });
      expect(g.projects.folder).toBeUndefined();
      expect(g.projects.web!.upstream).toEqual(["fold"]);
      // in step: nothing more to do
      expect(b.syncFolder(dir).changes).toEqual([]);
      writeFileSync(join(dir, PROJECT_FILE), "name: fold\nlabel: Folder 2\ndesk: true\n");
      expect(b.syncFolder(dir).changes.length).toBe(2);
      expect(b.graph().projects.fold).toMatchObject({ label: "Folder 2", desk: true, hue: 30 });
      // a new name with no project at the folder yet: declared
      const other = join(base, "brk", "fresh");
      mkdirSync(other);
      writeFileSync(join(other, PROJECT_FILE), "name: fresh-one\n");
      expect(b.register({ name: "b", harness: "codex", cwd: other }).project).toBe("fresh-one");
      expect(b.graph().projects["fresh-one"]!.path).toBe(other);
    } finally {
      b.close();
      rmSync(d, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!hasTmux())("abx spawn: where the window goes", () => {
  const sock = join(base, "tmux.sock");
  const t = (...args: string[]) => Bun.spawnSync(["tmux", "-S", sock, ...args], { env: { ...process.env, TMUX: "" } }).stdout.toString().trim();
  afterAll(() => t("kill-server"));
  const g = parseGraph("projects: {}\n");

  test("no session yet: a new one named after the main checkout", () => {
    const p = planSpawn(g, { target: wt, name: "h1", tmux: sock });
    expect(p.session).toMatchObject({ name: "my-app", exists: false });
    expect(p.home).toBe(repo);
    expect(p.dir).toBe(wt);
    expect(p.project.name).toBe("my-app");
  });
  test("a session started in the project's folder is reused, whatever its name", () => {
    t("new-session", "-d", "-s", "elsewhere", "-c", base);
    t("new-session", "-d", "-s", "mine", "-c", repo);
    expect(planSpawn(g, { target: wt, name: "h1", tmux: sock }).session).toMatchObject({ name: "mine", exists: true });
    // through a symlink to the folder too
    const link = join(base, "link-app");
    symlinkSync(repo, link);
    expect(planSpawn(g, { target: link, name: "h1", tmux: sock }).session.name).toBe("mine");
    // two sessions in the folder: the one named after it
    t("new-session", "-d", "-s", "my-app", "-c", repo);
    expect(planSpawn(g, { target: repo, name: "h1", tmux: sock }).session.name).toBe("my-app");
  });
  test(".abx-project and --session choose first", () => {
    writeFileSync(join(repo, PROJECT_FILE), "name: my-app\nspawn:\n  tmux_session: work.box\n  harness: codex\n");
    const p = planSpawn(g, { target: wt, name: "h1", tmux: sock });
    expect(p.session).toMatchObject({ name: "work_box", exists: false });
    expect(p.harness).toBe("codex");
    expect(planSpawn(g, { target: wt, name: "h1", tmux: sock, session: "elsewhere" }).session).toMatchObject({ name: "elsewhere", exists: true });
    rmSync(join(repo, PROJECT_FILE));
  });
  test("start: window in the chosen session, owner marked, brief typed", async () => {
    const { runSpawn } = await import("../src/spawn.ts");
    const { paneInfo, capture } = await import("../src/tmux.ts");
    const plan = planSpawn(g, { target: wt, name: "h2", tmux: sock, owner: "desk/lead", session: "fresh" });
    // a stand-in harness: shows a prompt, then echoes what is typed
    plan.command = `sh -c 'echo "❯ ready"; read line; echo "got: $line"; sleep 5'`;
    const r = await runSpawn(plan, "line one\nline two", { waitMs: 5000 });
    expect(r).toMatchObject({ ok: true, code: 0 });
    const info = paneInfo({ pane: r.pane!, socket: sock })!;
    expect(info).toMatchObject({ session: "fresh", window: "h2", owner: "desk/lead" });
    await Bun.sleep(400);
    expect(capture({ pane: r.pane!, socket: sock })).toContain("got: line one line two");
  });
  test("a declared project name works as the target; bad input is refused", () => {
    const dg = parseGraph(`projects:\n  app:\n    path: ${repo}\n`);
    expect(planSpawn(dg, { target: "app", name: "h1", tmux: sock }).dir).toBe(repo);
    expect(() => planSpawn(dg, { target: "nope", name: "h1", tmux: sock })).toThrow();
    expect(() => planSpawn(dg, { target: "app", name: "bad name", tmux: sock })).toThrow();
  });
});
