import { describe, expect, it } from "vitest";
import { checkRepoLocalBindingScope } from "../../../src/contracts/repo-local-scope.js";

const scope = (root: string, include: string[], exclude: string[] = []) => ({ root, include, exclude });
const repoLocal = (s: unknown) => ({ historyBindingId: "hb_1", storage: "repo-local", scope: s });

describe("checkRepoLocalBindingScope", () => {
  it.each([
    ["globstar", scope("", ["**"])],
    ["globstar-star", scope("", ["**/*"])],
    ["union containing the whole tree", scope("", ["docs/**", "**"])],
    ["duplicate rules", scope("", ["**", "**"])],
  ])("accepts a full-worktree scope: %s", (_name, s) => {
    expect(checkRepoLocalBindingScope(repoLocal(s))).toEqual({ ok: true });
  });

  it.each([
    ["docs-only include", scope("", ["docs/**"])],
    ["sub-root with globstar", scope("docs/", ["**"])],
    ["exclude of one directory", scope("", ["**"], ["vendor/**"])],
    ["exclude of .graft", scope("", ["**"], [".graft/**"])],
    ["non-prefix glob", scope("", ["**/*.ts"])],
    ["two disjoint directories", scope("", ["src/**", "docs/**"])],
  ])("refuses a partial scope: %s", (_name, s) => {
    expect(checkRepoLocalBindingScope(repoLocal(s))).toEqual({ ok: false, code: "PARTIAL_SCOPE" });
  });

  it("refuses a malformed scope and carries the G2.3 reason", () => {
    expect(checkRepoLocalBindingScope(repoLocal(scope("../x/", ["**"])))).toEqual({
      ok: false, code: "INVALID_SCOPE", reason: "DOT_SEGMENT",
    });
    expect(checkRepoLocalBindingScope(repoLocal({ root: "", include: ["**"] }))).toEqual({
      ok: false, code: "INVALID_SCOPE", reason: "BAD_KEYS",
    });
  });

  it("does not apply the rule to graft-managed bindings", () => {
    const b = { historyBindingId: "hb_1", storage: "graft-managed", scope: scope("docs/", ["**"]) };
    expect(checkRepoLocalBindingScope(b)).toEqual({ ok: true });
  });

  it.each([
    ["unknown field", { ...repoLocal(scope("", ["**"])), extra: 1 }],
    ["numeric binding id", { ...repoLocal(scope("", ["**"])), historyBindingId: 7 }],
    ["empty binding id", { ...repoLocal(scope("", ["**"])), historyBindingId: "" }],
    ["unknown storage", { ...repoLocal(scope("", ["**"])), storage: "elsewhere" }],
    ["missing scope", { historyBindingId: "hb_1", storage: "repo-local" }],
    ["missing storage", { historyBindingId: "hb_1", scope: scope("", ["**"]) }],
    ["missing binding id", { storage: "repo-local", scope: scope("", ["**"]) }],
    ["array", []],
    ["null", null],
  ])("refuses an invalid binding: %s", (_name, b) => {
    expect(checkRepoLocalBindingScope(b)).toEqual({ ok: false, code: "INVALID_BINDING" });
  });

  it("refuses an invalid binding even when storage is graft-managed", () => {
    const b = { historyBindingId: 7, storage: "graft-managed", scope: scope("", ["**"]) };
    expect(checkRepoLocalBindingScope(b)).toEqual({ ok: false, code: "INVALID_BINDING" });
  });
});
