import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { awesomeLua, titleNames, focusPane } from "../src/focus.ts";
import { hasTmux, sessionClients } from "../src/tmux.ts";

describe("raise: window title matching", () => {
  test("the tmux session name must appear as a whole word", () => {
    expect(titleNames("host ❐ API-Gateway-Services ● 1 CC", "API-Gateway-Services")).toBe(true);
    expect(titleNames("API-Gateway-Services", "API-Gateway-Services")).toBe(true);
    expect(titleNames("host ❐ API-Gateway-Services-2 ● 1", "API-Gateway-Services")).toBe(false);
    expect(titleNames("myAPI ● 1", "API")).toBe(false);
  });
});

describe("raise: awesome", () => {
  test("the Lua names the window by number and moves the pointer only when asked", () => {
    const lua = awesomeLua("0x034652a9", true);
    expect(lua).toContain(`c.window == ${0x034652a9}`);
    expect(lua).toContain("c:jump_to(false)");
    expect(lua).toContain("mouse.coords");
    expect(awesomeLua("0x10", false)).not.toContain("mouse.coords");
    expect(() => awesomeLua("0x1; os.execute('x')", true)).toThrow();
  });
});

// a private tmux server: never the user's
const dir = mkdtempSync(join(tmpdir(), "abx-focus-"));
const sock = join(dir, "sock");
const t = (...args: string[]) => Bun.spawnSync(["tmux", "-S", sock, ...args], { env: { ...process.env, TMUX: "" } }).stdout.toString().trim();
afterAll(() => {
  t("kill-server");
  rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(!hasTmux())("raise: tmux side", () => {
  test("selects the pane's window; with no client attached it says how to attach", () => {
    const p1 = t("new-session", "-d", "-P", "-F", "#{pane_id}", "-s", "work", "sleep 30");
    const p2 = t("new-window", "-d", "-P", "-F", "#{pane_id}", "-t", "work", "sleep 30");
    expect(sessionClients(sock, "work")).toEqual([]);
    const r = focusPane({ pane: p2, socket: sock });
    expect(r.ok).toBe(false);
    expect(r.tmux_session).toBe("work");
    expect(r.note).toContain("tmux attach -t 'work'");
    expect(t("display-message", "-p", "-t", "work", "#{pane_id}")).toBe(p2);
    expect(p1).not.toBe(p2);
    expect(focusPane({ pane: "%9999", socket: sock }).ok).toBe(false);
  });
});
