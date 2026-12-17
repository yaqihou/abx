import { describe, expect, test } from "bun:test";
import { BOOL_FLAGS } from "../src/cli.ts";
import { complete, TREE } from "../src/complete.ts";

const values = async (...words: string[]) => {
  const r = await complete(words);
  return [...r.items.map(([v]) => v), ...(r.directive ? [r.directive] : [])];
};

describe("abx __complete", () => {
  test("commands, subcommands and choices", async () => {
    expect(await values("")).toContain("send");
    expect(await values("project", "")).toContain("depend");
    expect(await values("send", "x", "s", "--kind", "")).toEqual(["request", "notify"]);
    expect(await values("install", "")).toEqual(["claude", "codex"]);
    expect(await values("spawn", "x", "y", "--brief", "")).toEqual([":files"]);
    expect(await values("send", "-m", "body text", "--")).toContain("--kind");
    expect(await values("ls", "--json", "-")).not.toContain("--json");
  });

  test("a flag is a switch in the tree exactly when the parser treats it as one", () => {
    const walk = (node: typeof TREE, at: string) => {
      for (const [name, f] of Object.entries(node.flags ?? {})) {
        expect({ flag: `${at} --${name}`, takesValue: Array.isArray(f) }).toEqual({ flag: `${at} --${name}`, takesValue: !BOOL_FLAGS.has(name) });
      }
      for (const [n, sub] of Object.entries(node.subs ?? {})) walk(sub, `${at} ${n}`.trim());
    };
    walk(TREE, "abx");
  });

  test("shell scripts parse", () => {
    for (const [shell, file] of [["zsh", "completions/_abx"], ["bash", "completions/abx.bash"]] as const) {
      if (!Bun.which(shell)) continue;
      expect(Bun.spawnSync([shell, "-n", file]).exitCode).toBe(0);
    }
  });
});
