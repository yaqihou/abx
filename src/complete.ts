/**
 * Tab completion for `abx`. The shell scripts in completions/ (`_abx` for zsh,
 * `abx.bash`) are thin: they run `abx __complete -- <words>`, which answers from
 * the tree below, one candidate a line: value<TAB>description. The lines
 * ":files" and ":dirs" ask the shell to complete paths there.
 *
 * Projects come from the graph file; session addresses from the daemon, asked
 * with a short timeout and never started: completion must not wait or wake abxd.
 * Install: see "Tab completion" in README.md.
 */
import { api, health } from "./client.ts";
import { loadGraph, projectNames } from "./graph.ts";
import { paths } from "./paths.ts";

type Kind = "addr" | "project" | "projectOrDir" | "files" | "dirs" | "any" | string[];
type Flag = string | [string, Kind];
interface Node {
  desc?: string;
  subs?: Record<string, Node>;
  flags?: Record<string, Flag>;
  args?: Kind[]; // positional kinds, in order; the last one repeats when `rest` is set
  rest?: boolean;
}

const json: Record<string, Flag> = { json: "machine-readable output" };
const as: Record<string, Flag> = { as: ["send as this address", "addr"] };
const dry: Record<string, Flag> = { "dry-run": "show what would change" };

export const TREE: Node = {
  flags: { instance: ["ABX instance", "any"], ...json },
  subs: {
    ls: { desc: "sessions with harness, status, pane, unread", flags: { all: "also gone sessions", past: "ended sessions (conversations)", limit: ["how many (--past)", "any"], ...json } },
    send: {
      desc: "send a message",
      args: ["addr", "any"],
      flags: { message: ["body", "any"], kind: ["message kind", ["request", "notify"]], ref: ["a reference (repeatable)", "any"], blocking: "you will wait on the reply", ...as, ...json },
    },
    reply: { desc: "answer a thread", args: ["any"], flags: { message: ["body", "any"], ref: ["a reference (repeatable)", "any"], ...as, ...json } },
    inbox: { desc: "read messages (default: the human's inbox)", flags: { as: ["whose inbox", "addr"], peek: "leave them unread", limit: ["how many", "any"], ...json } },
    log: { desc: "message log", flags: { thread: ["one thread", "any"], addr: ["one address", "addr"], limit: ["how many", "any"], follow: "keep printing", ...json } },
    watch: { desc: "live dashboard", flags: { interval: ["seconds", "any"], once: "draw once" } },
    web: { desc: "monitor in the browser", flags: { port: ["port", "any"], "read-only": "no graph editing", "no-daemon": "do not start abxd", "remote-edit": "allow editing from the tailnet" } },
    raise: { desc: "focus a session's terminal window", args: ["addr"], flags: { "no-pointer": "leave the mouse alone" } },
    end: { desc: "close a helper session", args: ["addr"], flags: { force: "even if it is not a helper", ...json } },
    adopt: { desc: "take a helper over (it becomes a user session)", args: ["addr"], flags: { to: ["new owner", "addr"], ...json } },
    dnd: { desc: "do not disturb", args: [["on", "off"], "addr"], flags: { message: ["why", "any"], ...json } },
    forget: { desc: "drop a session record", args: ["addr"], flags: json },
    asks: {
      desc: "your to-do list: what sessions need from you",
      flags: { all: "also closed ones (7 days)", ...json },
      subs: {
        ls: { desc: "open asks", flags: { all: "also closed ones (7 days)", ...json } },
        show: { desc: "one ask in full", args: ["any"], flags: json },
        answer: { desc: "answer an ask", args: ["any"], flags: { message: ["the answer", "any"], ...json } },
        dismiss: { desc: "no answer coming (the session is told)", args: ["any"], flags: { message: ["why", "any"], ...json } },
        done: { desc: "settled elsewhere", args: ["any"], flags: { message: ["note", "any"], ...json } },
      },
    },
    spawn: {
      desc: "start a helper session in tmux",
      args: ["projectOrDir", "any"],
      flags: { harness: ["which agent", ["claude", "codex"]], brief: ["brief file", "files"], message: ["brief text", "any"], session: ["tmux session", "any"], project: ["project", "project"], args: ["extra harness arguments", "any"], ...dry },
    },
    whoami: { desc: "the ABX session of the current pane", flags: json },
    project: {
      desc: "projects and their dependencies (layer 1)",
      flags: json,
      subs: {
        ls: { desc: "projects, dependencies and live sessions", flags: json },
        here: { desc: "which project this directory belongs to", flags: json },
        init: { desc: "write the folder's .abx-project", args: ["dirs"], flags: { name: ["project name", "any"], label: ["display label", "any"], hue: ["0-359", "any"], session: ["helper tmux session", "any"], force: "overwrite", ...dry } },
        sync: { desc: "apply the folder's .abx-project now", args: ["dirs"] },
        rename: { desc: "rename a project", args: ["project", "any"] },
        merge: { desc: "merge an earlier name of a project into it", args: ["project", "project"] },
        add: { desc: "add a project", args: ["any"], flags: { path: ["its folder", "dirs"], upstream: ["upstream projects, comma-separated", "project"] } },
        depend: { desc: "<project> depends on <upstream>", args: ["project", "project"] },
        undepend: { desc: "drop a dependency", args: ["project", "project"] },
        link: { desc: "projects that may talk", args: ["project", "project"] },
        unlink: { desc: "drop a link", args: ["project", "project"] },
        rm: { desc: "remove a project", args: ["project"] },
        style: { desc: "how monitors show it", args: ["project"], flags: { label: ["display label", "any"], "no-label": "no label", hue: ["0-359", "any"], "no-hue": "no hue" } },
        desk: { desc: "a central desk", args: ["project"], flags: { off: "no longer a desk" } },
        edit: { desc: "open the YAML file" },
        path: { desc: "where the YAML file is" },
        check: { desc: "check the YAML file" },
        proposals: { desc: "changes proposed by agents", flags: json },
        approve: { desc: "apply a proposal", args: ["any"] },
        reject: { desc: "drop a proposal", args: ["any"] },
      },
    },
    team: {
      desc: "the team inside a project (layer 2)",
      args: ["project"],
      flags: json,
      subs: {
        role: { desc: "a session's role", args: ["addr", "any"] },
        focus: { desc: "a session's focus", args: ["addr", "any"] },
        flow: { desc: "a hands results to b", args: ["addr", "addr"], flags: { label: ["flow label", "any"] } },
        unflow: { desc: "drop a flow", args: ["addr", "addr"] },
        hub: { desc: "everyone reports to <session>", args: ["addr"], flags: { both: "also hub to each member", label: ["flow label", "any"] } },
        chain: { desc: "a → b → c", args: ["addr"], rest: true },
        mesh: { desc: "drop the pattern", args: ["project"] },
        clear: { desc: "end of task: drop roles, focus, flows", args: ["project"] },
      },
    },
    graph: {
      desc: "the graph, as text, matrix, DOT, Mermaid or JSON",
      flags: { project: ["one project", "project"], matrix: "matrix view", dot: "Graphviz DOT", mermaid: "Mermaid", ...json },
      subs: { explain: { desc: "may <from> message <to>, and why", args: ["addr", "addr"] } },
    },
    daemon: {
      desc: "the broker, abxd",
      subs: {
        start: { desc: "start abxd" },
        stop: { desc: "stop abxd" },
        status: { desc: "is it running", flags: { shims: "each session's shim", supervisor: "one JSON status document, for a process supervisor", ...json } },
        restart: { desc: "restart abxd" },
        run: { desc: "run in the foreground" },
      },
    },
    install: { desc: "wire ABX into a harness", args: [["claude", "codex"]], flags: { hooks: "codex: also the hooks", ...dry } },
    uninstall: { desc: "unwire ABX from a harness", args: [["claude", "codex"]], flags: dry },
    doctor: { desc: "check setup; with a pane, screen detection", args: ["any"], flags: { tmux: ["tmux socket", "any"], ...json } },
    audit: { desc: "the audit log", flags: { limit: ["how many", "any"], ...json } },
    version: { desc: "the version" },
  },
};

const SHORT: Record<string, string> = { m: "message", k: "kind", t: "thread", r: "ref", n: "limit", i: "instance" };
const REPEATABLE = new Set(["ref"]);

async function sessions(): Promise<[string, string][]> {
  const p = paths();
  if (!(await health(p))) return [];
  try {
    const r = await api<{ peers: { addr: string; title?: string | null; status: string }[] }>(p, "/peers", { addr: null, all: false }, { signal: AbortSignal.timeout(800), retry: false });
    return [["human", "the user"], ...r.peers.map((s) => [s.addr, [s.status, s.title].filter(Boolean).join(" · ")] as [string, string])];
  } catch {
    return [["human", "the user"]];
  }
}

function projects(): [string, string][] {
  try {
    return projectNames(loadGraph(paths().graph)).map((n) => [n, "project"]);
  } catch {
    return [];
  }
}

type Out = { items: [string, string][]; directive: string | null };

async function values(kind: Kind): Promise<Out> {
  if (Array.isArray(kind)) return { items: kind.map((v) => [v, ""]), directive: null };
  if (kind === "files" || kind === "dirs") return { items: [], directive: `:${kind}` };
  if (kind === "addr") return { items: await sessions(), directive: null };
  if (kind === "project") return { items: projects(), directive: null };
  if (kind === "projectOrDir") return { items: projects(), directive: ":dirs" };
  return { items: [], directive: null };
}

const flagName = (w: string) => (w.startsWith("--") ? w.slice(2).split("=")[0]! : SHORT[w.slice(1)] ?? w.slice(1));
const flagKind = (f: Flag | undefined): Kind | null => (Array.isArray(f) ? f[1] : null);

/** Candidates for the last of `words` (the words after `abx`). */
export async function complete(words: string[]): Promise<Out> {
  const before = words.slice(0, -1);
  const current = words.at(-1) ?? "";
  let node = TREE;
  let flags: Record<string, Flag> = { ...TREE.flags };
  let positional = 0;
  for (let i = 0; i < before.length; i++) {
    const w = before[i]!;
    if (w === "--") return { items: [], directive: null };
    if (w.startsWith("-") && w !== "-") {
      if (!w.includes("=") && flagKind(flags[flagName(w)])) i++;
      continue;
    }
    if (positional === 0 && node.subs?.[w]) {
      node = node.subs[w]!;
      flags = { ...TREE.flags, ...node.flags };
      continue;
    }
    positional++;
  }

  const prev = before.at(-1);
  if (prev?.startsWith("-") && !prev.includes("=")) {
    const kind = flagKind(flags[flagName(prev)]);
    if (kind) return values(kind);
  }

  if (current.startsWith("-")) {
    const used = new Set(before.filter((w) => w.startsWith("-")).map(flagName));
    const items = Object.entries(flags)
      .filter(([n]) => !used.has(n) || REPEATABLE.has(n))
      .map(([n, f]) => [`--${n}`, Array.isArray(f) ? f[0] : f] as [string, string]);
    return { items, directive: null };
  }

  const items: [string, string][] = [];
  if (positional === 0 && node.subs) for (const [n, s] of Object.entries(node.subs)) items.push([n, s.desc ?? ""]);
  const args = node.args ?? [];
  const kind = args[positional] ?? (node.rest ? args.at(-1) : undefined);
  if (kind) {
    const v = await values(kind);
    items.push(...v.items);
    return { items, directive: v.directive };
  }
  return { items, directive: null };
}

/** `abx __complete -- <words…>`: print the candidates for the shell scripts. */
export async function printCompletions(argv: string[]): Promise<number> {
  const words = argv[0] === "--" ? argv.slice(1) : argv;
  let out: Out;
  try {
    out = await complete(words.length ? words : [""]);
  } catch {
    return 0; // never print an error into the command line
  }
  const clean = (s: string) => s.replace(/[\t\n]/g, " ");
  const lines = out.items.map(([v, d]) => `${clean(v)}\t${clean(d)}`);
  if (out.directive) lines.push(out.directive);
  if (lines.length) process.stdout.write(lines.join("\n") + "\n");
  return 0;
}
