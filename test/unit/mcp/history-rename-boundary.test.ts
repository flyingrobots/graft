import { describe, expect, it } from "vitest";
import { truncateLineage } from "../../../src/mcp/history-rename-boundary.js";

const scope = (...prefixes: string[]) => ({ root: "", include: prefixes.map((p) => `${p}/**`), exclude: [] as string[] });
const ALL = { root: "", include: ["**/*"], exclude: [] as string[] };
const seg = (path: string, extra: Record<string, unknown> = {}) => ({ path, ...extra });

describe("truncateLineage", () => {
  it("cuts src/private.ts -> docs/example.ts at the docs boundary and leaks nothing", () => {
    const result = truncateLineage({ lineage: [seg("docs/example.ts"), seg("src/private.ts")], view: scope("docs"), tracked: ALL });
    expect(result).toEqual({ segments: [{ path: "docs/example.ts" }], timeline: "partial" });
    expect(JSON.stringify(result)).not.toContain("private");
    expect(JSON.stringify(result)).not.toContain("src");
  });

  it("returns a fully visible lineage unchanged and complete", () => {
    const lineage = [seg("docs/b.md", { from: { commit: "abc" } }), seg("docs/a.md", { through: { observedAt: "2026-06-01T00:00:00.000Z" } })];
    expect(truncateLineage({ lineage, view: scope("docs"), tracked: ALL })).toEqual({ segments: lineage, timeline: "complete" });
  });

  it("does not stitch across a hidden hop even when older segments are visible again", () => {
    const result = truncateLineage({ lineage: [seg("docs/c.md"), seg("src/b.ts"), seg("docs/a.md")], view: scope("docs"), tracked: ALL });
    expect(result.segments).toEqual([{ path: "docs/c.md" }]);
    expect(result.timeline).toBe("partial");
  });

  it("does not treat a sibling directory sharing a name prefix as inside the view", () => {
    expect(truncateLineage({ lineage: [seg("docsx/a.md")], view: scope("docs"), tracked: ALL }).segments).toEqual([]);
  });

  it("is bounded by the tracked scope as well as the view", () => {
    const result = truncateLineage({ lineage: [seg("docs/b.md"), seg("src/a.ts")], view: ALL, tracked: scope("docs") });
    expect(result).toEqual({ segments: [{ path: "docs/b.md" }], timeline: "partial" });
  });

  it("applies the current deny policy and denies when the policy throws or answers non-boolean", () => {
    const lineage = [seg("docs/b.md"), seg("docs/secret.md"), seg("docs/a.md")];
    expect(truncateLineage({ lineage, view: ALL, tracked: ALL, isDenied: (p) => p === "docs/secret.md" }).segments).toEqual([{ path: "docs/b.md" }]);
    expect(truncateLineage({ lineage, view: ALL, tracked: ALL, isDenied: () => { throw new Error("x"); } }).segments).toEqual([]);
    expect(truncateLineage({ lineage, view: ALL, tracked: ALL, isDenied: (() => "no") as unknown as () => boolean }).segments).toEqual([]);
  });

  it("authorizes nothing under a scope it cannot prove", () => {
    const globby = { root: "", include: ["docs/*.md"], exclude: [] as string[] };
    expect(truncateLineage({ lineage: [seg("docs/a.md")], view: globby, tracked: ALL })).toEqual({ segments: [], timeline: "partial" });
    const excluded = { root: "", include: ["**/*"], exclude: ["docs/**"] };
    expect(truncateLineage({ lineage: [seg("docs/a.md")], view: excluded, tracked: ALL }).segments).toEqual([]);
    expect(() => truncateLineage({ lineage: [seg("docs/a.md")], view: { bad: true }, tracked: ALL })).toThrow();
  });

  it("looks identical whether one or many segments are hidden, and when the newest is hidden", () => {
    const one = truncateLineage({ lineage: [seg("docs/a.md"), seg("src/x.ts")], view: scope("docs"), tracked: ALL });
    const many = truncateLineage({ lineage: [seg("docs/a.md"), seg("src/x.ts"), seg("src/y.ts"), seg("lib/z.ts")], view: scope("docs"), tracked: ALL });
    expect(many).toEqual(one);
    expect(Object.keys(many).sort()).toEqual(["segments", "timeline"]);
    expect(truncateLineage({ lineage: [seg("src/x.ts")], view: scope("docs"), tracked: ALL })).toEqual({ segments: [], timeline: "partial" });
  });

  it("refuses unknown, inherited, accessor and non-string fields", () => {
    const base = { lineage: [seg("docs/a.md")], view: ALL, tracked: ALL };
    expect(() => truncateLineage({ ...base, extra: 1 } as never)).toThrow();
    expect(() => truncateLineage(Object.assign(Object.create({ isDenied: () => false }), base))).toThrow();
    expect(() => truncateLineage({ ...base, lineage: [seg("docs/a.md", { rename: "x" })] })).toThrow();
    expect(() => truncateLineage({ ...base, lineage: [seg(5 as never)] })).toThrow();
    expect(() => truncateLineage({ ...base, lineage: [Object.create({ path: "docs/a.md" })] })).toThrow();
    expect(() => truncateLineage({ ...base, lineage: [seg("../etc/passwd")] })).toThrow();
    expect(() => truncateLineage({ ...base, lineage: [seg("docs/a.md", { from: { commit: 7 } })] })).toThrow();
    expect(() => truncateLineage({ ...base, lineage: "docs/a.md" as never })).toThrow();
    const accessor = { ...base };
    Object.defineProperty(accessor, "lineage", { get: () => base.lineage, enumerable: true });
    expect(() => truncateLineage(accessor)).toThrow();
    const accessorSegment = {} as never;
    Object.defineProperty(accessorSegment, "path", { get: () => "docs/a.md", enumerable: true });
    expect(() => truncateLineage({ ...base, lineage: [accessorSegment] })).toThrow();
  });

  it("snapshots caller values as plain data: accessors refused, copies detached", () => {
    let reads = 0;
    const lineage: { path: string; from?: { commit: string } }[] = [seg("docs/a.md", { from: { commit: "abc" } }) as { path: string; from: { commit: string } }];
    const view = { root: "", get include() { reads += 1; return ["docs/**"]; }, exclude: [] as string[] };
    expect(() => truncateLineage({ lineage, view, tracked: ALL })).toThrow();
    expect(reads).toBe(0);
    const result = truncateLineage({ lineage, view: ALL, tracked: ALL });
    expect(result.segments[0]).not.toBe(lineage[0]);
    expect(result.segments[0]?.from).not.toBe(lineage[0]?.from);
    (result.segments[0] as { path: string }).path = "mutated";
    expect(lineage[0]?.path).toBe("docs/a.md");
  });

  it("bounds the lineage length", () => {
    const long = Array.from({ length: 4097 }, (_, i) => seg(`docs/f${String(i)}.md`));
    expect(() => truncateLineage({ lineage: long, view: ALL, tracked: ALL })).toThrow(/too long/i);
  });

  it("holds no state across interleaved calls", async () => {
    const a = { lineage: [seg("docs/a.md"), seg("src/a.ts")], view: scope("docs"), tracked: ALL };
    const b = { lineage: [seg("src/b.ts"), seg("docs/b.md")], view: ALL, tracked: ALL };
    const [ra, rb, ra2] = await Promise.all([
      Promise.resolve().then(() => truncateLineage(a)),
      Promise.resolve().then(() => truncateLineage(b)),
      Promise.resolve().then(() => truncateLineage(a)),
    ]);
    expect(ra).toEqual(ra2);
    expect(ra.segments).toHaveLength(1);
    expect(rb.segments).toHaveLength(2);
  });
});
