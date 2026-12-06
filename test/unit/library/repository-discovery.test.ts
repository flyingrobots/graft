// SPDX-License-Identifier: Apache-2.0
// © James Ross Ω FLYING•ROBOTS <https://github.com/flyingrobots>

import { describe, expect, it } from "vitest";
import {
  HostDeclarationTable,
  InvalidDiscoveryGrantError,
  MAX_METADATA_ABOVE,
  resolveWorkspace,
  type DiscoveryCandidate,
  type DiscoveryProbe,
  type GitMarker,
} from "../../../src/daemon/repository-discovery.js";
import { FileObjectHandle, OpenedResourceRefusal } from "../../../src/operations/opened-resource.js";

const key = (c: DiscoveryCandidate): string => ("within" in c ? `root:${c.path}` : `above:${String(c.above)}`);

/** A probe over a fake tree of markers. Records every candidate it is asked about. */
function fakeProbe(markers: Record<string, GitMarker>, delayMs = 0): DiscoveryProbe & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    async markerAt(candidate) {
      asked.push(key(candidate));
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      return markers[key(candidate)] ?? null;
    },
  };
}

const docsGrant = { kind: "directory", rootId: "root_1" } as const;

describe("scoped-directory fallback", () => {
  it("is the same outcome whether or not a parent repository exists, and never asks above the root", async () => {
    const withParent = fakeProbe({ "above:1": { kind: "git-dir" }, "above:2": { kind: "git-dir" } });
    const withoutParent = fakeProbe({});

    const a = await resolveWorkspace({ grant: docsGrant }, withParent);
    const b = await resolveWorkspace({ grant: docsGrant }, withoutParent);

    expect(a).toEqual(b);
    expect(a).toEqual({
      kind: "scoped-directory-workspace",
      rootId: "root_1",
      reason: "no-repository-in-grant",
    });
    expect(withParent.asked.some((entry) => entry.startsWith("above:"))).toBe(false);
  });

  it("does not disclose a parent repository in anything it returns", async () => {
    const probe = fakeProbe({ "above:1": { kind: "git-dir" } });
    const outcome = await resolveWorkspace({ grant: docsGrant }, probe);
    expect(JSON.stringify(outcome)).not.toContain("above");
  });

  it("is distinct from the Git workspace a broader grant discovers later", async () => {
    const probe = fakeProbe({ "above:1": { kind: "git-dir" } });
    const narrow = await resolveWorkspace({ grant: docsGrant }, probe);
    const broad = await resolveWorkspace({ grant: { ...docsGrant, metadataAbove: 1 } }, probe);

    expect(narrow.kind).toBe("scoped-directory-workspace");
    expect(broad).toEqual({
      kind: "authorized-discovered-git-workspace",
      rootId: docsGrant.rootId,
      locator: { above: 1 },
    });
  });
});

describe("authorized Git discovery", () => {
  it("finds the nearest repository inside the grant, walking up to the root", async () => {
    const probe = fakeProbe({ "root:": { kind: "git-dir" } });
    const outcome = await resolveWorkspace({ grant: docsGrant, startPath: "src/deep/dir" }, probe);

    expect(outcome).toEqual({
      kind: "authorized-discovered-git-workspace",
      rootId: docsGrant.rootId,
      locator: { within: "root", path: "" },
    });
    expect(probe.asked).toEqual(["root:src/deep/dir", "root:src/deep", "root:src", "root:"]);
  });

  it("prefers a nested repository over the enclosing one", async () => {
    const probe = fakeProbe({ "root:vendor/lib": { kind: "git-dir" }, "root:": { kind: "git-dir" } });
    const outcome = await resolveWorkspace({ grant: docsGrant, startPath: "vendor/lib/src" }, probe);
    expect(outcome).toEqual({
      kind: "authorized-discovered-git-workspace",
      rootId: docsGrant.rootId,
      locator: { within: "root", path: "vendor/lib" },
    });
  });

  it("walks above the root only as many levels as the grant names", async () => {
    const probe = fakeProbe({ "above:2": { kind: "git-dir" } });
    const one = await resolveWorkspace({ grant: { ...docsGrant, metadataAbove: 1 } }, probe);
    expect(one.kind).toBe("scoped-directory-workspace");
    expect(probe.asked).not.toContain("above:2");

    const two = await resolveWorkspace({ grant: { ...docsGrant, metadataAbove: 2 } }, probe);
    expect(two).toEqual({ kind: "authorized-discovered-git-workspace", rootId: docsGrant.rootId, locator: { above: 2 } });
  });

  it("treats a submodule whose git dir is inside the grant as a repository", async () => {
    const probe = fakeProbe({ "root:sub": { kind: "git-file", commonDir: "inside-grant" } });
    const outcome = await resolveWorkspace({ grant: docsGrant, startPath: "sub" }, probe);
    expect(outcome.kind).toBe("authorized-discovered-git-workspace");
  });
});

describe("metadataAbove bounds", () => {
  it.each([Infinity, -1, 1.5, Number.NaN, MAX_METADATA_ABOVE + 1])(
    "refuses metadataAbove %s before asking the probe anything",
    async (metadataAbove) => {
      const probe = fakeProbe({ "root:": { kind: "git-dir" } });
      await expect(resolveWorkspace({ grant: { ...docsGrant, metadataAbove } }, probe)).rejects.toBeInstanceOf(
        InvalidDiscoveryGrantError,
      );
      expect(probe.asked).toEqual([]);
    },
  );

  it("accepts the largest bounded count", async () => {
    const probe = fakeProbe({});
    await resolveWorkspace({ grant: { ...docsGrant, metadataAbove: MAX_METADATA_ABOVE } }, probe);
    expect(probe.asked).toContain(`above:${String(MAX_METADATA_ABOVE)}`);
  });
});

describe("linked worktrees", () => {
  const linked = { "root:": { kind: "git-file", commonDir: "external" } } as const;

  it("does not claim Git identity without access to the external common directory", async () => {
    const outcome = await resolveWorkspace({ grant: docsGrant }, fakeProbe(linked));
    expect(outcome).toEqual({
      kind: "scoped-directory-workspace",
      rootId: "root_1",
      reason: "linked-worktree-common-dir-unauthorized",
    });
  });

  it("is a Git workspace when the grant covers the common directory", async () => {
    const outcome = await resolveWorkspace(
      { grant: { ...docsGrant, commonDirAccess: true } },
      fakeProbe(linked),
    );
    expect(outcome.kind).toBe("authorized-discovered-git-workspace");
  });
});

describe("traversal", () => {
  it.each(["../escape", "/etc", "a/../../b", "a//b", "a\\b", ".", ""])(
    "refuses start path %j before probing",
    async (startPath) => {
      const probe = fakeProbe({});
      await expect(resolveWorkspace({ grant: docsGrant, startPath }, probe)).rejects.toMatchObject({
        code: "PATH_OUTSIDE_ROOT",
      });
      expect(probe.asked).toEqual([]);
    },
  );

  it("refuses with the opened-resource refusal type", async () => {
    await expect(
      resolveWorkspace({ grant: docsGrant, startPath: "../x" }, fakeProbe({})),
    ).rejects.toBeInstanceOf(OpenedResourceRefusal);
  });
});

describe("object-only", () => {
  it("produces an object-only receipt with no workspace and no probing", async () => {
    const probe = fakeProbe({ "root:": { kind: "git-dir" } });
    const handle = new FileObjectHandle("object_1", { readBytes: () => Promise.resolve(new Uint8Array()) });

    const outcome = await resolveWorkspace({ grant: { kind: "file-object", handle } }, probe);

    expect(outcome).toEqual({
      kind: "object-only-operation",
      receipt: {
        resourceScope: { kind: "file-object", objectId: "object_1" },
        workspace: null,
        workspaceView: null,
        incarnation: null,
        storage: { registry: "none", cache: "memory" },
      },
    });
    expect(probe.asked).toEqual([]);
  });
});

describe("host-declared workspaces", () => {
  const ids = () => {
    let n = 0;
    return { next: () => `decl_${String(++n)}` };
  };

  it("resolves by declaration id for the declaring holder, with no discovery", () => {
    const table = new HostDeclarationTable(ids());
    const id = table.declare("holder-a", "ws_known");
    expect(table.resolve("holder-a", id)).toEqual({
      kind: "host-declared-workspace",
      workspaceId: "ws_known",
    });
  });

  it("grants nothing to another holder, an unknown id, or a bare workspace id", () => {
    const table = new HostDeclarationTable(ids());
    const id = table.declare("holder-a", "ws_known");
    expect(table.resolve("holder-b", id)).toBeNull();
    expect(table.resolve("holder-a", "decl_999")).toBeNull();
    expect(table.resolve("holder-a", "ws_known")).toBeNull();
  });

  it("does not survive a restart: a fresh table resolves nothing", () => {
    const first = new HostDeclarationTable(ids());
    const id = first.declare("holder-a", "ws_known");
    const restarted = new HostDeclarationTable(ids());
    expect(restarted.resolve("holder-a", id)).toBeNull();
  });

  it("refuses an id the id port reissues for a live declaration", () => {
    const table = new HostDeclarationTable({ next: () => "same" });
    table.declare("holder-a", "ws_1");
    expect(() => table.declare("holder-b", "ws_2")).toThrow();
    expect(table.resolve("holder-a", "same")).toEqual({
      kind: "host-declared-workspace",
      workspaceId: "ws_1",
    });
  });
});

describe("concurrency and restart", () => {
  it("keeps concurrent resolutions with different latencies independent", async () => {
    const jobs = Array.from({ length: 40 }, (_, index) => {
      const hasGit = index % 2 === 0;
      const probe = fakeProbe(hasGit ? { "root:": { kind: "git-dir" } } : {}, (index % 5) + 1);
      const grant = { kind: "directory", rootId: `root_${String(index)}` } as const;
      return { hasGit, grant, probe };
    });

    const outcomes = await Promise.all(jobs.map((job) => resolveWorkspace({ grant: job.grant }, job.probe)));

    outcomes.forEach((outcome, index) => {
      const job = jobs[index];
      if (job === undefined) throw new Error("missing job");
      if (job.hasGit) {
        expect(outcome.kind).toBe("authorized-discovered-git-workspace");
      } else {
        expect(outcome).toMatchObject({ kind: "scoped-directory-workspace", rootId: `root_${String(index)}` });
      }
    });
  });

  it("gives the same result from a fresh resolver after a restart", async () => {
    const markers = { "root:docs": { kind: "git-dir" } } as const;
    const before = await resolveWorkspace({ grant: docsGrant, startPath: "docs/a" }, fakeProbe(markers));
    const after = await resolveWorkspace({ grant: docsGrant, startPath: "docs/a" }, fakeProbe(markers));
    expect(after).toEqual(before);
  });

  it("issues distinct ids for concurrent declarations", async () => {
    let n = 0;
    const table = new HostDeclarationTable({ next: () => `decl_${String(++n)}` });
    const issued = await Promise.all(
      Array.from({ length: 30 }, (_, i) => Promise.resolve().then(() => table.declare(`h${String(i % 3)}`, `ws_${String(i)}`))),
    );
    expect(new Set(issued).size).toBe(30);
  });
});
