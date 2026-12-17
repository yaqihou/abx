/**
 * `abx install|uninstall claude|codex` and `abx doctor`.
 *
 * Changes are idempotent and every edited file gets a one-time backup
 * (<file>.abx-backup). --dry-run prints what would change.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { selfCommand, health } from "./client.ts";
import { paths } from "./paths.ts";
import { loadGraph } from "./graph.ts";
import { capture, hasTmux, paneInfo } from "./tmux.ts";
import { detectFor, promptIsEmpty } from "./detect/rules.ts";
import { harnessFromArgv } from "./proc.ts";
import type { Harness } from "./types.ts";

interface Opts {
  dryRun: boolean;
  native: boolean;
  hooks?: boolean; // codex: also install UserPromptSubmit/Stop hooks (opt-in)
}

function shq(s: string): string {
  return /^[A-Za-z0-9_\/.:=@%+-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`;
}

function abxCommand(): string[] {
  return process.env.ABX_BIN ? [process.env.ABX_BIN] : selfCommand();
}

function abxShell(...args: string[]): string {
  return [...abxCommand(), ...args].map(shq).join(" ");
}

function backup(file: string): void {
  const b = `${file}.abx-backup`;
  if (existsSync(file) && !existsSync(b)) copyFileSync(file, b);
}

function run(cmd: string[], dry: boolean): boolean {
  console.log(`${dry ? "would run" : "run"}: ${cmd.map(shq).join(" ")}`);
  if (dry) return true;
  const r = spawnSync(cmd[0]!, cmd.slice(1), { stdio: "inherit" });
  return r.status === 0;
}

// ---------------- Claude Code ----------------

const CLAUDE_EVENTS: { event: string; hook: string; matcher?: string }[] = [
  { event: "SessionStart", hook: "session-start" },
  { event: "UserPromptSubmit", hook: "prompt-submit" },
  { event: "Stop", hook: "stop" },
  { event: "Notification", hook: "notification" },
  // Claude Code's own SendMessage: routed to abx_send (or checked), and recorded when it runs
  { event: "PreToolUse", hook: "pretool-sendmessage", matcher: "SendMessage" },
  { event: "PostToolUse", hook: "posttool-sendmessage", matcher: "SendMessage" },
];

function claudeSettingsFile(): string {
  return process.env.ABX_CLAUDE_SETTINGS || join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "settings.json");
}

function isAbxHook(cmd: string, hook: string): boolean {
  return /\babx\b|cli\.ts/.test(cmd) && cmd.includes(` hook ${hook}`);
}

/** Pure: return settings with ABX hooks added or removed. */
export function editClaudeHooks(settings: any, mode: "install" | "uninstall", command: (hook: string) => string, native: boolean): any {
  const s = structuredClone(settings ?? {});
  s.hooks ??= {};
  const events = [...CLAUDE_EVENTS];
  void native; // --native is now the default (kept for old command lines)
  const allHooks = [...CLAUDE_EVENTS.map((e) => e.hook), "pretool-sendmessage"];
  // strip existing abx entries
  for (const ev of Object.keys(s.hooks)) {
    const groups = (s.hooks[ev] as any[]) ?? [];
    for (const g of groups) g.hooks = (g.hooks ?? []).filter((h: any) => !allHooks.some((n) => isAbxHook(String(h.command ?? ""), n)));
    s.hooks[ev] = groups.filter((g: any) => (g.hooks ?? []).length > 0);
    if (!s.hooks[ev].length) delete s.hooks[ev];
  }
  if (mode === "install") {
    for (const e of events) {
      s.hooks[e.event] ??= [];
      const group: any = { hooks: [{ type: "command", command: command(e.hook), timeout: 10 }] };
      if (e.matcher) group.matcher = e.matcher;
      s.hooks[e.event].push(group);
    }
  }
  if (!Object.keys(s.hooks).length) delete s.hooks;
  return s;
}

const COMMAND_MARK = "<!-- installed by `abx install claude`; changes here are overwritten -->";

/** Slash commands ABX adds to Claude Code: file name -> content. `abx` is the shell command that runs ABX. */
export function claudeCommands(abx: string): Record<string, string> {
  return {
    "abx-dnd.md": `---
description: 'ABX: mark this session "do not disturb" for other agent sessions ("/abx-dnd off" clears it)'
argument-hint: "[off | why, in plain words]"
allowed-tools: Bash(${abx} dnd:*)
disable-model-invocation: true
---
${COMMAND_MARK}
!\`${abx} dnd $ARGUMENTS\`

The line above is what ABX answered when this session was marked. Tell the user what it says in one short sentence, and do nothing else.
`,
    "abx-adopt.md": `---
description: "ABX: take this helper session over; it becomes yours and nothing closes it (abx end refuses it)"
allowed-tools: Bash(${abx} adopt:*)
disable-model-invocation: true
---
${COMMAND_MARK}
!\`${abx} adopt\`

The line above is what ABX answered. Tell the user what it says in one short sentence. From now on you work for the user in this session: do not end it, and do not wait for your former owner to close you.
`,
  };
}

function installCommands(mode: "install" | "uninstall", dir: string, dry: boolean): void {
  for (const [name, content] of Object.entries(claudeCommands(abxShell()))) {
    const file = join(dir, name);
    const ours = existsSync(file) && readFileSync(file, "utf8").includes(COMMAND_MARK);
    if (mode === "install") {
      if (existsSync(file) && !ours) {
        console.log(`keep ${file} (not written by abx)`);
        continue;
      }
      console.log(`${dry ? "would write" : "write"} ${file} (slash command /${name.replace(/\.md$/, "")})`);
      if (!dry) {
        mkdirSync(dir, { recursive: true });
        writeFileSync(file, content);
      }
    } else if (ours) {
      console.log(`${dry ? "would remove" : "remove"} ${file}`);
      if (!dry) rmSync(file);
    }
  }
}

function installClaude(mode: "install" | "uninstall", o: Opts): number {
  const file = claudeSettingsFile();
  const settings = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  const next = editClaudeHooks(settings, mode, (h) => abxShell("hook", h), o.native);
  console.log(`${o.dryRun ? "would update" : "update"} ${file} (hooks: ${mode === "install" ? CLAUDE_EVENTS.map((e) => e.event + (e.matcher ? `[${e.matcher}]` : "")).join(", ") : "removed"})`);
  if (!o.dryRun) {
    backup(file);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(next, null, 2) + "\n");
  }
  installCommands(mode, join(dirname(file), "commands"), o.dryRun);
  const [bin, ...pre] = abxCommand();
  if (mode === "install") {
    spawnSync("claude", ["mcp", "remove", "-s", "user", "abx"], { stdio: "ignore" });
    // the name goes before -e: `-e` takes a list and would swallow it
    if (!run(["claude", "mcp", "add", "abx", "-s", "user", "-e", "ABX_HARNESS=claude-code", "--", bin!, ...pre, "shim"], o.dryRun)) {
      console.error("abx: `claude mcp add` failed; the hooks are installed, the MCP server is not. Fix the error above and run `abx install claude` again.");
      return 1;
    }
    console.log(`
Claude Code is set up. Push delivery (messages appear in an idle session by themselves) needs
the session to load ABX as a channel, which is a research-preview feature:

  claude --dangerously-load-development-channels server:abx

and accept the one-time "local development" prompt. Without the flag, messages are still
delivered: at the end of each turn (Stop hook) or by a short tmux prompt when the session is idle.
/abx-dnd in a session marks it "do not disturb" for other sessions (/abx-dnd off clears it).
/abx-adopt in a helper session (one started with abx spawn) takes it over: it becomes yours, and abx end refuses it.
Name a session with ABX_NAME=<name> (or rename its tmux window). Its project is taken from the repository it runs in, or ABX_PROJECT=<project>.`);
  } else {
    run(["claude", "mcp", "remove", "-s", "user", "abx"], o.dryRun);
  }
  return 0;
}

// ---------------- Codex ----------------

function codexHome(): string {
  return process.env.CODEX_HOME || join(homedir(), ".codex");
}

/** Pure: rewrite the top-level `notify = [...]` so abx runs first and chains to the previous program. */
export function editCodexNotify(toml: string, mode: "install" | "uninstall", abxArgv: string[]): string {
  const lines = toml.split("\n");
  const firstTable = lines.findIndex((l) => /^\s*\[/.test(l));
  const top = firstTable < 0 ? lines.length : firstTable;
  const idx = lines.slice(0, top).findIndex((l) => /^\s*notify\s*=/.test(l));
  let current: string[] = [];
  if (idx >= 0) {
    try {
      current = JSON.parse(lines[idx]!.replace(/^\s*notify\s*=\s*/, "").replace(/'/g, '"'));
    } catch {
      current = [];
    }
  }
  const chainAt = current.indexOf("--chain");
  const isAbx = current.includes("codex-notify") && current.includes("hook") && chainAt !== -1;
  const previous = isAbx ? current.slice(chainAt + 1) : isAbxBare(current) ? [] : current;
  let next: string[] | null;
  if (mode === "install") next = [...abxArgv, "hook", "codex-notify", ...(previous.length ? ["--chain", ...previous] : ["--chain"])];
  else next = previous.length ? previous : null;
  const line = next ? `notify = ${JSON.stringify(next)}` : null;
  if (idx >= 0) {
    if (line) lines[idx] = line;
    else lines.splice(idx, 1);
  } else if (line) {
    lines.splice(top, 0, line);
  }
  return lines.join("\n");
}

function isAbxBare(argv: string[]): boolean {
  return argv.includes("hook") && argv.includes("codex-notify");
}

/** Pure: add/remove ABX hooks in a Codex hooks.json document. */
export function editCodexHooks(doc: any, mode: "install" | "uninstall", command: (hook: string) => string): any {
  const d = structuredClone(doc ?? {});
  d.hooks ??= {};
  const events = [
    { event: "UserPromptSubmit", hook: "prompt-submit" },
    { event: "Stop", hook: "stop" },
  ];
  for (const ev of Object.keys(d.hooks)) {
    for (const g of d.hooks[ev] as any[]) g.hooks = (g.hooks ?? []).filter((h: any) => !events.some((e) => isAbxHook(String(h.command ?? ""), e.hook)));
    d.hooks[ev] = (d.hooks[ev] as any[]).filter((g) => (g.hooks ?? []).length);
    if (!d.hooks[ev].length) delete d.hooks[ev];
  }
  if (mode === "install") {
    for (const e of events) {
      d.hooks[e.event] ??= [];
      d.hooks[e.event].push({ hooks: [{ type: "command", command: command(e.hook), timeout: 10 }] });
    }
  }
  return d;
}

function installCodex(mode: "install" | "uninstall", o: Opts): number {
  const home = codexHome();
  const cfg = join(home, "config.toml");
  const toml = existsSync(cfg) ? readFileSync(cfg, "utf8") : "";
  const nextToml = editCodexNotify(toml, mode, abxCommand());
  console.log(`${o.dryRun ? "would update" : "update"} ${cfg} (notify ${mode === "install" ? "-> abx, chained to the previous notify program" : "restored"})`);
  if (!o.dryRun && nextToml !== toml) {
    backup(cfg);
    writeFileSync(cfg, nextToml);
  }
  const hooksFile = join(home, "hooks.json");
  const hooks = existsSync(hooksFile) ? JSON.parse(readFileSync(hooksFile, "utf8")) : {};
  const hookMode = mode === "install" && o.hooks ? "install" : "uninstall";
  const nextHooks = editCodexHooks(hooks, hookMode, (h) => abxShell("hook", h));
  if (JSON.stringify(nextHooks) !== JSON.stringify(hooks) && existsSync(hooksFile) || hookMode === "install") {
    console.log(`${o.dryRun ? "would update" : "update"} ${hooksFile} (${hookMode === "install" ? "add" : "remove"} abx UserPromptSubmit/Stop hooks)`);
    if (!o.dryRun) {
      backup(hooksFile);
      writeFileSync(hooksFile, JSON.stringify(nextHooks, null, 2) + "\n");
    }
  }
  const [bin, ...pre] = abxCommand();
  if (mode === "install") {
    spawnSync("codex", ["mcp", "remove", "abx"], { stdio: "ignore" });
    if (!run(["codex", "mcp", "add", "abx", "--env", "ABX_HARNESS=codex", "--", bin!, ...pre, "shim"], o.dryRun)) {
      console.error("abx: `codex mcp add` failed; the notify program is installed, the MCP server is not. Fix the error above and run `abx install codex` again.");
      return 1;
    }
    console.log(`
Codex is set up: the abx MCP server, plus the notify program (turn-complete -> idle; your
previous notify program still runs). Messages reach Codex by a short tmux prompt as soon as
it is idle. --hooks also installs Stop/UserPromptSubmit hooks (experimental; Codex asks you
to trust them once).`);
  } else {
    run(["codex", "mcp", "remove", "abx"], o.dryRun);
  }
  return 0;
}

export async function install(mode: "install" | "uninstall", target: string, o: Opts): Promise<number> {
  switch (target) {
    case "claude":
    case "claude-code":
      return installClaude(mode, o);
    case "codex":
      return installCodex(mode, o);
    case "antigravity":
    case "agy":
      console.log(`Antigravity: add an MCP server named "abx" running: ${abxShell("shim")}
with env ABX_HARNESS=antigravity, in Antigravity's MCP settings. Status is read from the tmux
screen and delivery uses tmux, so no hooks are needed.`);
      return 0;
    default:
      throw new Error(`usage: abx ${mode} claude|codex|antigravity [--dry-run]`);
  }
}

// ---------------- doctor ----------------

export async function doctor(pane: string | undefined, json: boolean, socket: string | null = null): Promise<number> {
  if (pane) {
    const ref = { pane, socket };
    const info = paneInfo(ref);
    if (!info) {
      console.error(`no tmux pane ${pane}`);
      return 1;
    }
    let harness: Harness = "generic";
    const cmd = info.command;
    const guess = harnessFromArgv([cmd]);
    if (guess) harness = guess;
    else if (/^\d+\.\d+/.test(cmd) || cmd === "node") harness = "claude-code"; // claude shows its version as the command
    if (process.env.ABX_HARNESS) harness = process.env.ABX_HARNESS as Harness;
    const text = capture(ref) ?? "";
    const ansi = capture(ref, true) ?? "";
    const det = detectFor(harness, { text, title: info.title });
    const empty = promptIsEmpty(harness, ansi);
    const res = { pane, harness, command: cmd, title: info.title, state: det.state, rule: det.rule, prompt_empty: empty };
    if (json) console.log(JSON.stringify(res, null, 2));
    else
      console.log(
        `pane ${pane}: ${harness} (command ${cmd})\n  title        ${JSON.stringify(info.title)}\n  state        ${det.state}  (rule ${det.rule ?? "-"})\n  prompt empty ${empty === null ? "unknown" : empty}`,
      );
    return 0;
  }
  const p = paths();
  const checks: { name: string; ok: boolean; detail: string }[] = [];
  checks.push({ name: "tmux", ok: hasTmux(), detail: hasTmux() ? "found" : "not found (status detection and nudges need tmux)" });
  const h = await health(p);
  checks.push({ name: "daemon", ok: !!h, detail: h ? `running, pid ${h.pid}` : "not running (starts automatically on first use)" });
  const g = loadGraph(p.graph);
  checks.push({
    name: "projects",
    ok: g.errors.length === 0,
    detail: g.errors.length
      ? g.errors.join("; ")
      : existsSync(p.graph)
        ? `${p.graph} (${Object.keys(g.projects).length} project(s))${g.warnings.length ? `; ${g.warnings.join("; ")}` : ""}`
        : "no projects file yet (abx project add ...)",
  });
  const cs = claudeSettingsFile();
  const settings = existsSync(cs) ? readFileSync(cs, "utf8") : "";
  checks.push({ name: "claude hooks", ok: settings.includes(" hook stop"), detail: settings.includes(" hook stop") ? cs : "not installed (abx install claude)" });
  const cm = spawnSync("claude", ["mcp", "get", "abx"], { encoding: "utf8" });
  checks.push({ name: "claude mcp", ok: cm.status === 0, detail: cm.status === 0 ? "abx server configured" : "not configured" });
  const ct = existsSync(join(codexHome(), "config.toml")) ? readFileSync(join(codexHome(), "config.toml"), "utf8") : "";
  checks.push({ name: "codex mcp", ok: /\[mcp_servers\.abx\]/.test(ct), detail: /\[mcp_servers\.abx\]/.test(ct) ? "configured" : "not configured (abx install codex)" });
  checks.push({ name: "codex notify", ok: /notify\s*=.*codex-notify.*--chain|notify\s*=.*hook.*codex-notify/.test(ct), detail: "turn-complete status" });
  if (json) console.log(JSON.stringify(checks, null, 2));
  else for (const c of checks) console.log(`${c.ok ? "✓" : "✗"} ${c.name.padEnd(13)} ${c.detail}`);
  return 0;
}
