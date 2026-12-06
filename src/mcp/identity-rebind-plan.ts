export interface IdentityDerivation {
  readonly oldWorkspaceId: string;
  readonly newWorkspaceId: string;
}

export interface IdentityRebindHold {
  readonly newWorkspaceId: string;
  readonly oldWorkspaceIds: readonly string[];
  readonly reason: "collision" | "occupied";
}

export interface IdentityRebindPlan {
  readonly rebinds: readonly IdentityDerivation[];
  readonly held: readonly IdentityRebindHold[];
  readonly unchanged: readonly string[];
}

export interface IdentityRebindInput {
  readonly existing: readonly string[];
  readonly derivations: readonly IdentityDerivation[];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function onlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => own.includes(key));
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isDerivation(value: unknown): value is IdentityDerivation {
  return isObject(value)
    && onlyKeys(value, ["oldWorkspaceId", "newWorkspaceId"])
    && typeof value["oldWorkspaceId"] === "string"
    && typeof value["newWorkspaceId"] === "string";
}

function isHold(value: unknown): value is IdentityRebindHold {
  return isObject(value)
    && onlyKeys(value, ["newWorkspaceId", "oldWorkspaceIds", "reason"])
    && typeof value["newWorkspaceId"] === "string"
    && isStringArray(value["oldWorkspaceIds"])
    && (value["reason"] === "collision" || value["reason"] === "occupied");
}

export function isIdentityRebindPlan(value: unknown): value is IdentityRebindPlan {
  return isObject(value)
    && onlyKeys(value, ["rebinds", "held", "unchanged"])
    && Array.isArray(value["rebinds"]) && value["rebinds"].every(isDerivation)
    && Array.isArray(value["held"]) && value["held"].every(isHold)
    && isStringArray(value["unchanged"]);
}

const byString = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Plan how existing workspaces move when the identity version changes the IDs they derive.
 * A workspace moves only to an unclaimed, unoccupied ID. Two workspaces deriving the same
 * new ID, or a move onto an ID another existing workspace owns, is held: the plan never
 * merges workspaces, views, bindings or history stores. Pure; it mutates nothing.
 */
export function planIdentityRebind(input: IdentityRebindInput): IdentityRebindPlan {
  if (!isStringArray(input.existing)) throw new TypeError("existing workspace IDs must be strings");
  if (!Array.isArray(input.derivations) || !input.derivations.every(isDerivation)) {
    throw new TypeError("derivations must be { oldWorkspaceId, newWorkspaceId } with string IDs and no other fields");
  }
  const existing = new Set(input.existing);
  const seenOld = new Set<string>();
  for (const { oldWorkspaceId } of input.derivations) {
    if (!existing.has(oldWorkspaceId)) throw new RangeError(`unknown existing workspace ${oldWorkspaceId}`);
    if (seenOld.has(oldWorkspaceId)) throw new RangeError(`workspace ${oldWorkspaceId} has more than one derivation`);
    seenOld.add(oldWorkspaceId);
  }

  const unchanged: string[] = [];
  const claims = new Map<string, string[]>();
  for (const { oldWorkspaceId, newWorkspaceId } of input.derivations) {
    if (oldWorkspaceId === newWorkspaceId) {
      unchanged.push(oldWorkspaceId);
      continue;
    }
    claims.set(newWorkspaceId, [...(claims.get(newWorkspaceId) ?? []), oldWorkspaceId]);
  }

  const rebinds: IdentityDerivation[] = [];
  const held: IdentityRebindHold[] = [];
  for (const [newWorkspaceId, claimants] of claims) {
    const oldWorkspaceIds = [...claimants].sort(byString);
    if (oldWorkspaceIds.length > 1) {
      held.push({ newWorkspaceId, oldWorkspaceIds, reason: "collision" });
    } else if (existing.has(newWorkspaceId)) {
      held.push({ newWorkspaceId, oldWorkspaceIds, reason: "occupied" });
    } else {
      rebinds.push({ oldWorkspaceId: oldWorkspaceIds[0] ?? "", newWorkspaceId });
    }
  }
  return {
    rebinds: rebinds.sort((a, b) => byString(a.oldWorkspaceId, b.oldWorkspaceId)),
    held: held.sort((a, b) => byString(a.newWorkspaceId, b.newWorkspaceId)),
    unchanged: unchanged.sort(byString),
  };
}
