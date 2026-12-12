import "server-only";
import { randomUUID } from "node:crypto";
import { getStore, type Store } from "@netlify/blobs";
import {
  createEmptyTikTokShowcaseCollection,
  normalizeTikTokShowcaseCollection,
  type TikTokShowcaseCollection,
  type TikTokShowcaseEnvironment,
} from "./tiktok-showcase.ts";

export const TIKTOK_SHOWCASE_STORE_NAMES: Readonly<Record<TikTokShowcaseEnvironment, string>> = Object.freeze({
  sandbox: "valent-tiktok-showcase-sandbox",
  public: "valent-tiktok-showcase-public",
});

const BLOB_KEY = "showcase-v1";
const LOCK_LEASE_MS = 15_000;
const LOCK_WAIT_ATTEMPTS = 20;
const LOCK_WAIT_MS = 50;
const BLOBS_REQUEST_TIMEOUT_MS = 8_000;

type ConditionalBlobStore = Pick<Store, "getWithMetadata" | "setJSON">;

type Lease = { owner: string; expiresAt: number };

type StoredEnvelope = {
  version: 1;
  lease: Lease | null;
  metadataById: TikTokShowcaseCollection["metadataById"];
  editorialById: TikTokShowcaseCollection["editorialById"];
};

type Snapshot = { envelope: StoredEnvelope | null; etag: string | null };

export type TikTokShowcaseStoreErrorCode =
  | "SHOWCASE_STORE_UNAVAILABLE"
  | "SHOWCASE_STORE_CORRUPT"
  | "SHOWCASE_LOCK_TIMEOUT"
  | "SHOWCASE_LOCK_LOST";

const messages: Record<TikTokShowcaseStoreErrorCode, string> = {
  SHOWCASE_STORE_UNAVAILABLE: "TikTok showcase storage is temporarily unavailable.",
  SHOWCASE_STORE_CORRUPT: "TikTok showcase storage could not be validated.",
  SHOWCASE_LOCK_TIMEOUT: "TikTok showcase is being updated; retry shortly.",
  SHOWCASE_LOCK_LOST: "TikTok showcase update lost its storage lock.",
};

export class TikTokShowcaseStoreError extends Error {
  readonly code: TikTokShowcaseStoreErrorCode;

  constructor(code: TikTokShowcaseStoreErrorCode) {
    super(messages[code]);
    this.name = "TikTokShowcaseStoreError";
    this.code = code;
  }
}

export type TikTokShowcaseTransaction = {
  read(): Promise<TikTokShowcaseCollection>;
  save(collection: TikTokShowcaseCollection): Promise<void>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function emptyEnvelope(): StoredEnvelope {
  return { version: 1, lease: null, ...createEmptyTikTokShowcaseCollection() };
}

function validateEnvelope(value: unknown, environment: TikTokShowcaseEnvironment): StoredEnvelope {
  if (!isRecord(value) || value.version !== 1) {
    throw new TikTokShowcaseStoreError("SHOWCASE_STORE_CORRUPT");
  }
  const lease = value.lease;
  const leaseValid = lease === null || (isRecord(lease) && typeof lease.owner === "string" &&
    lease.owner.length > 0 && Number.isSafeInteger(lease.expiresAt) && (lease.expiresAt as number) > 0);
  if (!leaseValid) throw new TikTokShowcaseStoreError("SHOWCASE_STORE_CORRUPT");
  try {
    return {
      version: 1,
      lease: lease as Lease | null,
      ...normalizeTikTokShowcaseCollection({
        metadataById: value.metadataById,
        editorialById: value.editorialById,
      }, environment),
    };
  } catch {
    throw new TikTokShowcaseStoreError("SHOWCASE_STORE_CORRUPT");
  }
}

function waitFor(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/** Prevents the Blobs SDK retry policy from holding a request indefinitely. */
export function createShowcaseBlobsFetch(fetchImplementation: typeof fetch = globalThis.fetch): typeof fetch {
  return async (input, init) => {
    const timeout = AbortSignal.timeout(BLOBS_REQUEST_TIMEOUT_MS);
    const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    try {
      const response = await fetchImplementation(input, { ...init, signal });
      if (response.status === 403 || response.status === 429 || response.status >= 500) {
        void response.body?.cancel().catch(() => undefined);
        return new Response(null, { status: 408, statusText: "Request Timeout" });
      }
      return response;
    } catch {
      return new Response(null, { status: 408, statusText: "Request Timeout" });
    }
  };
}

export function createTikTokShowcaseRepository(options: {
  store: ConditionalBlobStore;
  environment: TikTokShowcaseEnvironment;
  now?: () => number;
  wait?: (milliseconds: number) => Promise<void>;
}) {
  const now = options.now ?? Date.now;
  const wait = options.wait ?? waitFor;

  async function readSnapshot(): Promise<Snapshot> {
    try {
      const result = await options.store.getWithMetadata(BLOB_KEY, { type: "json", consistency: "strong" });
      if (!result) return { envelope: null, etag: null };
      return { envelope: validateEnvelope(result.data, options.environment), etag: result.etag ?? null };
    } catch (error) {
      if (error instanceof TikTokShowcaseStoreError) throw error;
      throw new TikTokShowcaseStoreError("SHOWCASE_STORE_UNAVAILABLE");
    }
  }

  async function conditionalWrite(envelope: StoredEnvelope, etag: string | null): Promise<string | null> {
    try {
      const result = await options.store.setJSON(BLOB_KEY, envelope, etag
        ? { onlyIfMatch: etag }
        : { onlyIfNew: true });
      return result.modified ? result.etag ?? null : null;
    } catch {
      throw new TikTokShowcaseStoreError("SHOWCASE_STORE_UNAVAILABLE");
    }
  }

  function assertLease(snapshot: Snapshot, owner: string): asserts snapshot is Snapshot & { envelope: StoredEnvelope; etag: string } {
    if (!snapshot.envelope || !snapshot.etag || snapshot.envelope.lease?.owner !== owner ||
      snapshot.envelope.lease.expiresAt <= now()) {
      throw new TikTokShowcaseStoreError("SHOWCASE_LOCK_LOST");
    }
  }

  async function read(): Promise<TikTokShowcaseCollection> {
    const snapshot = await readSnapshot();
    if (!snapshot.envelope) return createEmptyTikTokShowcaseCollection();
    return normalizeTikTokShowcaseCollection(snapshot.envelope, options.environment);
  }

  async function withLock<T>(operation: (transaction: TikTokShowcaseTransaction) => Promise<T>): Promise<T> {
    const owner = randomUUID();
    let acquired: Snapshot | null = null;

    for (let attempt = 0; attempt < LOCK_WAIT_ATTEMPTS; attempt += 1) {
      const current = await readSnapshot();
      if (current.envelope?.lease && current.envelope.lease.expiresAt > now()) {
        await wait(LOCK_WAIT_MS);
        continue;
      }
      const base = current.envelope ?? emptyEnvelope();
      const next: StoredEnvelope = { ...base, lease: { owner, expiresAt: now() + LOCK_LEASE_MS } };
      const etag = await conditionalWrite(next, current.etag);
      if (etag) {
        acquired = { envelope: next, etag };
        break;
      }
      await wait(LOCK_WAIT_MS);
    }

    if (!acquired) throw new TikTokShowcaseStoreError("SHOWCASE_LOCK_TIMEOUT");

    const transaction: TikTokShowcaseTransaction = {
      read: async () => {
        const current = await readSnapshot();
        assertLease(current, owner);
        return normalizeTikTokShowcaseCollection(current.envelope, options.environment);
      },
      save: async (collection) => {
        const normalized = normalizeTikTokShowcaseCollection(collection, options.environment);
        const current = await readSnapshot();
        assertLease(current, owner);
        const next: StoredEnvelope = {
          version: 1,
          lease: { owner, expiresAt: now() + LOCK_LEASE_MS },
          ...normalized,
        };
        const etag = await conditionalWrite(next, current.etag);
        if (!etag) throw new TikTokShowcaseStoreError("SHOWCASE_LOCK_LOST");
      },
    };

    let result!: T;
    let operationError: unknown;
    let failed = false;
    try {
      result = await operation(transaction);
    } catch (error) {
      failed = true;
      operationError = error;
    }

    let releaseError: unknown;
    try {
      const current = await readSnapshot();
      assertLease(current, owner);
      const etag = await conditionalWrite({ ...current.envelope, lease: null }, current.etag);
      if (!etag) throw new TikTokShowcaseStoreError("SHOWCASE_LOCK_LOST");
    } catch (error) {
      releaseError = error;
    }

    if (failed) throw operationError;
    if (releaseError) throw releaseError;
    return result;
  }

  return { read, withLock };
}

export function getTikTokShowcaseRepository(environment: TikTokShowcaseEnvironment) {
  try {
    const store = getStore({
      name: TIKTOK_SHOWCASE_STORE_NAMES[environment],
      consistency: "strong",
      fetch: createShowcaseBlobsFetch(),
    });
    return createTikTokShowcaseRepository({ store, environment });
  } catch {
    throw new TikTokShowcaseStoreError("SHOWCASE_STORE_UNAVAILABLE");
  }
}
