import { describe, expect, test } from "bun:test";
import { claudeCommands, editClaudeHooks, editCodexHooks, editCodexNotify } from "../src/install.ts";

const cmd = (h: string) => `/usr/bin/abx hook ${h}`;

describe("claude settings", () => {
  test("install is idempotent and keeps other hooks", () => {
    const before = { model: "x", hooks: { Stop: [{ hooks: [{ type: "command", command: "say done" }] }] } };
    const once = editClaudeHooks(before, "install", cmd, false);
    const twice = editClaudeHooks(once, "install", cmd, false);
    expect(twice).toEqual(once);
    expect(once.model).toBe("x");
    expect(once.hooks.Stop.length).toBe(2);
    expect(once.hooks.SessionStart[0].hooks[0].command).toBe("/usr/bin/abx hook session-start");
    expect(once.hooks.PreToolUse[0].matcher).toBe("SendMessage");
    expect(once.hooks.PostToolUse[0].matcher).toBe("SendMessage");
  });
  test("native adds the SendMessage guard", () => {
    const s = editClaudeHooks({}, "install", cmd, true);
    expect(s.hooks.PreToolUse[0].matcher).toBe("SendMessage");
  });
  test("uninstall restores", () => {
    const before = { hooks: { Stop: [{ hooks: [{ type: "command", command: "say done" }] }] } };
    const after = editClaudeHooks(editClaudeHooks(before, "install", cmd, true), "uninstall", cmd, true);
    expect(after).toEqual(before);
    expect(editClaudeHooks(editClaudeHooks({}, "install", cmd, false), "uninstall", cmd, false)).toEqual({});
  });
});

describe("codex notify", () => {
  test("chains the previous program and is reversible", () => {
    const toml = `model = "x"\nnotify = ["codex-notify"]\n\n[tui]\nfoo = 1\n`;
    const inst = editCodexNotify(toml, "install", ["/usr/bin/abx"]);
    expect(inst).toContain(`notify = ["/usr/bin/abx","hook","codex-notify","--chain","codex-notify"]`);
    expect(editCodexNotify(inst, "install", ["/usr/bin/abx"])).toBe(inst);
    expect(editCodexNotify(inst, "uninstall", ["/usr/bin/abx"])).toBe(`model = "x"\nnotify = ["codex-notify"]\n\n[tui]\nfoo = 1\n`);
  });
  test("no previous notify", () => {
    const inst = editCodexNotify(`[tui]\nfoo = 1\n`, "install", ["abx"]);
    expect(inst.startsWith(`notify = ["abx","hook","codex-notify","--chain"]`)).toBe(true);
    expect(editCodexNotify(inst, "uninstall", ["abx"])).toBe(`[tui]\nfoo = 1\n`);
  });
  test("codex hooks", () => {
    const doc = { hooks: { SessionStart: [{ hooks: [{ command: "x" }] }] } };
    const inst = editCodexHooks(doc, "install", cmd);
    expect(inst.hooks.Stop[0].hooks[0].command).toBe("/usr/bin/abx hook stop");
    expect(editCodexHooks(inst, "uninstall", cmd)).toEqual(doc);
  });
});

describe("Claude Code slash commands", () => {
  test("/abx-dnd runs `abx dnd` with what the user typed, and only the user starts it", () => {
    const files = claudeCommands("/opt/abx/abx");
    const md = files["abx-dnd.md"]!;
    expect(md.startsWith("---\n")).toBe(true);
    expect(md).toContain("allowed-tools: Bash(/opt/abx/abx dnd:*)");
    expect(md).toContain("disable-model-invocation: true");
    expect(md).toContain("!`/opt/abx/abx dnd $ARGUMENTS`");
  });
  test("/abx-adopt runs `abx adopt` on the session itself, and only the user starts it", () => {
    const md = claudeCommands("/opt/abx/abx")["abx-adopt.md"]!;
    expect(md).toContain("allowed-tools: Bash(/opt/abx/abx adopt:*)");
    expect(md).toContain("disable-model-invocation: true");
    expect(md).toContain("!`/opt/abx/abx adopt`");
  });
});
