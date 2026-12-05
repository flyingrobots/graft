import { describe, it, expect } from "vitest";
import { diffOutlines } from "../../../src/parser/diff.js";
import { extractOutline } from "../../../src/parser/outline.js";
import type { OutlineEntry } from "../../../src/parser/types.js";

function methodSignatures(source: string, lang: "ts" | "js"): (string | undefined)[] {
  const cls = extractOutline(source, lang).entries.find((e) => e.kind === "class");
  return (cls?.children ?? []).map((c: OutlineEntry) => c.signature);
}

function changedNames(oldSrc: string, newSrc: string, lang: "ts" | "js"): string[] {
  const diff = diffOutlines(
    extractOutline(oldSrc, lang).entries,
    extractOutline(newSrc, lang).entries,
  );
  const childChanged = diff.changed.flatMap((c) => c.childDiff?.changed.map((k) => k.name) ?? []);
  return [...diff.changed.map((c) => c.name), ...childChanged];
}

describe("parser: function kind is part of the signature", () => {
  const kinds: Record<string, string> = {
    plain: "class A { n(x) { return x; } }",
    async: "class A { async n(x) { return x; } }",
    generator: "class A { *n(x) { yield x; } }",
    asyncGenerator: "class A { async *n(x) { yield x; } }",
    static: "class A { static n(x) { return x; } }",
    staticAsync: "class A { static async n(x) { return x; } }",
  };

  it("gives every method kind a distinct signature", () => {
    const sigs = Object.values(kinds).map((s) => methodSignatures(s, "js")[0]);
    expect(new Set(sigs).size).toBe(sigs.length);
    for (const s of sigs) expect(s).toContain("n(x)");
  });

  it("distinguishes getters from setters and plain methods", () => {
    const get = methodSignatures("class A { get v() { return 1; } }", "js")[0];
    const set = methodSignatures("class A { set v(y) { } }", "js")[0];
    const plain = methodSignatures("class A { v() { return 1; } }", "js")[0];
    expect(new Set([get, set, plain]).size).toBe(3);
  });

  it("distinguishes function declarations by async and generator", () => {
    const sig = (s: string) => extractOutline(s, "js").entries[0]?.signature;
    const sigs = [
      sig("export function f(x) { return x; }"),
      sig("export async function f(x) { return x; }"),
      sig("export function* f(x) { yield x; }"),
      sig("export async function* f(x) { yield x; }"),
    ];
    expect(new Set(sigs).size).toBe(4);
  });

  it("distinguishes exported arrow functions by async", () => {
    const sig = (s: string) => extractOutline(s, "ts").entries[0]?.signature;
    expect(sig("export const f = (x: number) => x;")).not.toBe(
      sig("export const f = async (x: number) => x;"),
    );
  });

  it("reports async to async-generator as a changed method", () => {
    expect(changedNames(kinds["async"]!, kinds["asyncGenerator"]!, "js")).toContain("n");
  });

  it("reports sync to async as a changed method", () => {
    expect(changedNames(kinds["plain"]!, kinds["async"]!, "js")).toContain("n");
  });

  it("does not report an unchanged method", () => {
    expect(changedNames(kinds["async"]!, kinds["async"]!, "js")).toEqual([]);
  });
});
