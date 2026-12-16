import { describe, expect, test } from "bun:test";
import { depKey, layerProjects, orderInLayers } from "../src/web/ui/layers.ts";

describe("graph layers", () => {
  test("a project sits one layer after its deepest upstream", () => {
    const L = layerProjects(["a", "b", "c", "d"], [["a", "b"], ["b", "c"], ["a", "c"], ["a", "d"]]);
    expect([...["a", "b", "c", "d"].map((n) => L.layer.get(n))]).toEqual([0, 1, 2, 1]);
    expect(L.count).toBe(3);
    expect(L.cycles).toEqual([]);
    expect(L.back.size).toBe(0);
  });

  test("linked projects take their partner's layer; unrelated ones go last", () => {
    const L = layerProjects(["up", "down", "side", "far", "alone", "x", "y"], [["up", "down"]], [["down", "side"], ["side", "far"], ["x", "y"]]);
    expect(L.layer.get("side")).toBe(1);
    expect(L.layer.get("far")).toBe(1);
    expect([...L.loose].sort()).toEqual(["alone", "x", "y"]);
    expect(L.layer.get("alone")).toBe(L.count);
  });

  test("no dependencies: no layers", () => {
    const L = layerProjects(["a", "b"], [], [["a", "b"]]);
    expect(L.count).toBe(0);
    expect(L.loose.size).toBe(2);
  });

  test("a circle is reported and still laid out in layers", () => {
    // core serves three apps; one of them is also declared upstream of core
    const deps: [string, string][] = [["core", "app1"], ["core", "app2"], ["core", "app3"], ["app3", "core"], ["app1", "leaf"]];
    const L = layerProjects(["core", "app1", "app2", "app3", "leaf"], deps);
    expect(L.cycles).toEqual([["core", "app3"]]);
    expect([...L.cyclic].sort()).toEqual([depKey("app3", "core"), depKey("core", "app3")].sort());
    expect([...L.back]).toEqual([depKey("app3", "core")]);
    expect(L.layer.get("core")).toBe(0);
    expect(L.layer.get("app3")).toBe(1);
    expect(L.layer.get("leaf")).toBe(2);
  });

  test("a longer circle, self-dependencies and unknown names", () => {
    const L = layerProjects(["a", "b", "c"], [["a", "b"], ["b", "c"], ["c", "a"], ["a", "a"], ["a", "ghost"]]);
    expect(L.cycles.length).toBe(1);
    expect(L.cyclic.size).toBe(3);
    expect(L.back.size).toBe(1);
    expect(new Set(L.layer.values())).toEqual(new Set([0, 1, 2]));
    expect(L.layer.has("ghost")).toBe(false);
  });

  test("the starting order keeps a project near its relations", () => {
    const deps: [string, string][] = [["a", "y"], ["b", "x"]];
    const L = layerProjects(["a", "b", "x", "y"], deps);
    const pos = orderInLayers(L, deps);
    expect(Math.sign(pos.get("a")! - pos.get("b")!)).toBe(Math.sign(pos.get("y")! - pos.get("x")!));
    expect(pos.get("a")! + pos.get("b")!).toBe(0);
  });
});
