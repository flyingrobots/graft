import {
  openManagedStore,
  stampIdentityRecord,
  type MigrationStep,
  type OpenManagedStoreResult,
} from "./store-migration.js";
import type { RecordStore } from "./record-store.js";
import { IDENTITY_VERSION } from "./workspace-registry.js";

/** v1 stores predate the identity record; their workspace IDs were derived with identity version 1. */
const LEGACY_IDENTITY_VERSION = 1;
const IDENTITY_RECORD = "store/identity.json";

const identityVersionStamp: MigrationStep = {
  from: 1,
  to: 2,
  id: "identity-version-stamp",
  records: [IDENTITY_RECORD],
  apply: ({ store }) => stampIdentityRecord(store, LEGACY_IDENTITY_VERSION),
};

/** The contiguous chain from store major 1 to `STORE_FORMAT_MAJOR`. */
export const STORE_MIGRATIONS: readonly MigrationStep[] = [identityVersionStamp];

/** Open the managed store with the real migration chain and this build's identity version. */
export function openGraftManagedStore(
  store: RecordStore,
  options: { readonly resumeAfterRollback?: boolean | undefined } = {},
): Promise<OpenManagedStoreResult> {
  return openManagedStore({
    store,
    steps: STORE_MIGRATIONS,
    identityVersion: IDENTITY_VERSION,
    resumeAfterRollback: options.resumeAfterRollback,
  });
}
