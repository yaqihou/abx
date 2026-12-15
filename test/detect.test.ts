import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { detectFor, nativeName, promptIsEmpty, sessionTitle } from "../src/detect/rules.ts";

const fx = (n: string) => readFileSync(join(import.meta.dir, "fixtures", n), "utf8");
const RULE = "─".repeat(60);

describe("claude code detection", () => {
  test("real working screen", () => {
    const d = detectFor("claude-code", { text: fx("claude-working.screen"), title: fx("claude-working.title").trim() });
    expect(d.state).toBe("working");
  });

  test("idle prompt box", () => {
    const text = ["● Done. All tests pass.", "", RULE, "❯ ", RULE, "  ⏵⏵ auto mode on (shift+tab to cycle)"].join("\n");
    expect(detectFor("claude-code", { text, title: "✳ Project" }).state).toBe("idle");
  });

  test("permission prompt is blocked", () => {
    const text = [
      "● Bash(rm -rf build)",
      RULE,
      " Bash command",
      "   rm -rf build",
      " Do you want to proceed?",
      " ❯ 1. Yes",
      "   2. Yes, and don't ask again",
      "   3. No, and tell Claude what to do differently (esc)",
      "",
      " Esc to cancel · Tab to amend · ctrl+e to explain",
    ].join("\n");
    expect(detectFor("claude-code", { text, title: "✳ Project" }).state).toBe("blocked");
  });

  test("spinner title means working", () => {
    expect(detectFor("claude-code", { text: "", title: "⠂ Project" }).state).toBe("working");
  });

  test("prompt emptiness", () => {
    const empty = [RULE, "❯ ", RULE].join("\n");
    const typed = [RULE, "❯ fix the build please", RULE].join("\n");
    const placeholder = [RULE, "❯ \x1b[2mTry \"refactor foo\"\x1b[0m", RULE].join("\n");
    expect(promptIsEmpty("claude-code", empty)).toBe(true);
    expect(promptIsEmpty("claude-code", typed)).toBe(false);
    expect(promptIsEmpty("claude-code", placeholder)).toBe(true);
    expect(promptIsEmpty("claude-code", "no prompt here")).toBeNull();
  });
});

describe("codex detection", () => {
  test("working footer", () => {
    const text = ["• Running tests", "", "◦ Working (12s • esc to interrupt)", "", "› ", "  ? for shortcuts"].join("\n");
    expect(detectFor("codex", { text, title: "" }).state).toBe("working");
  });
  test("spinner title", () => {
    expect(detectFor("codex", { text: "", title: "⠋ codex" }).state).toBe("working");
  });
  test("approval prompt", () => {
    const text = ["Would you like to run the following command?", "  $ rm -rf build", "› 1. Yes, proceed (y)", "  2. No (esc)"].join("\n");
    expect(detectFor("codex", { text, title: "" }).state).toBe("blocked");
  });
  test("idle prompt", () => {
    const text = ["• Done.", "", "› Ask Codex to do anything", "", "  100% context left"].join("\n");
    expect(detectFor("codex", { text, title: "" }).state).toBe("idle");
  });
  test("placeholder counts as empty", () => {
    expect(promptIsEmpty("codex", "› \x1b[2mAsk Codex to do anything\x1b[22m")).toBe(true);
    expect(promptIsEmpty("codex", "› run the tests")).toBe(false);
  });
});

describe("antigravity detection", () => {
  test("working spinner", () => {
    expect(detectFor("antigravity", { text: "⠹ Thinking about it\n", title: "" }).state).toBe("working");
  });
  test("idle footer", () => {
    expect(detectFor("antigravity", { text: "> \n? for shortcuts\n", title: "" }).state).toBe("idle");
  });
});

describe("real codex screen", () => {
  test("idle after a turn", () => {
    const d = detectFor("codex", { text: fx("codex-idle.screen"), title: "proj" });
    expect(d.state).toBe("idle");
  });
});

describe("session titles", () => {
  test("harness session names from the terminal title", () => {
    expect(sessionTitle("✳ People page model mapping")).toBe("People page model mapping");
    expect(sessionTitle("⠂ desk-helper")).toBe("desk-helper");
    expect(sessionTitle("✳ Claude Code")).toBeNull();
    expect(sessionTitle("yaqi@host:~/src")).toBeNull();
    expect(sessionTitle("")).toBeNull();
    expect(nativeName("desk-helper [91f9a3]")).toBe("desk-helper");
    expect(nativeName("desk-helper")).toBe("desk-helper");
  });
});
