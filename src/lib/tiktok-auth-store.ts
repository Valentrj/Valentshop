import "server-only";
import { AsyncLocalStorage } from "node:async_hooks";
import { getStore, type Store } from "@netlify/blobs";
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";

const STORE_NAME = "valent-tiktok-auth";
const SANDBOX_STORE_NAME = "valent-tiktok-auth-sandbox";
const BLOB_KEY = "authorization-v1";
const LOCK_LEASE_MS = 15_000;
const LOCK_WAIT_ATTEMPTS = 20;
const LOCK_WAIT_MS = 50;
const BLOBS_OPERATION_TIMEOUT_MS = 8_000;
const MAX_PENDING_OAUTH_STATES = 20;

type BlobOperationBudget = {
  deadline: number;
  controller: AbortController;
};

const blobOperationContext = new AsyncLocalStorage<BlobOperationBudget>();

export type TikTokAuthorization = {
  accessToken: string;
  refreshToken: string;
  accessTokenExpiresAt: number;
  refreshTokenExpiresAt: number;
  openId: string;
  scopes: string[];
};

export type TikTokAuthStoreErrorCode =
  | "MISSING_ENCRYPTION_KEY"
  | "INVALID_ENCRYPTION_KEY"
  | "INVALID_AUTHORIZATION"
  | "CORRUPT_AUTHORIZATION_STORE"
  | "AUTHORIZATION_STORE_UNAVAILABLE"
  | "AUTHORIZATION_STORE_TIMEOUT"
  | "AUTHORIZATION_UPDATE_FAILED"
  | "AUTHORIZATION_LOCK_TIMEOUT"
  | "AUTHORIZATION_LOCK_LOST"
  | "INVALID_OAUTH_STATE"
  | "OAUTH_STATE_CAPACITY";

export class TikTokAuthStoreError extends Error {
  readonly code: TikTokAuthStoreErrorCode;

  constructor(code: TikTokAuthStoreErrorCode) {
    super(errorMessages[code]);
    this.name = "TikTokAuthStoreError";
    this.code = code;
  }
}

const errorMessages: Record<TikTokAuthStoreErrorCode, string> = {
  MISSING_ENCRYPTION_KEY: "TikTok token encryption is not configured.",
  INVALID_ENCRYPTION_KEY: "TikTok token encryption configuration is invalid.",
  INVALID_AUTHORIZATION: "TikTok authorization data is invalid.",
  CORRUPT_AUTHORIZATION_STORE: "TikTok authorization storage could not be validated.",
  AUTHORIZATION_STORE_UNAVAILABLE: "TikTok authorization storage is temporarily unavailable.",
  AUTHORIZATION_STORE_TIMEOUT: "TikTok authorization storage timed out.",
  AUTHORIZATION_UPDATE_FAILED: "TikTok authorization update failed; stored authorization was preserved.",
  AUTHORIZATION_LOCK_TIMEOUT: "TikTok authorization is currently being updated; retry shortly.",
  AUTHORIZATION_LOCK_LOST: "TikTok authorization update lost its storage lock; no overwrite was applied.",
  INVALID_OAUTH_STATE: "TikTok authorization state is invalid.",
  OAUTH_STATE_CAPACITY: "Too many TikTok authorization attempts are pending.",
};

type EncryptedAuthorization = {
  version: 1;
  iv: string;
  ciphertext: string;
  tag: string;
};

type Lease = {
  owner: string;
  expiresAt: number;
};

type PendingOAuthState = {
  hash: string;
  expiresAt: number;
  environment?: TikTokOAuthEnvironment;
};

export type TikTokOAuthEnvironment = "production" | "sandbox";

type StoredEnvelope = {
  version: 1;
  authorization: EncryptedAuthorization | null;
  lease: Lease | null;
  pendingOAuthStates: PendingOAuthState[];
};

type BlobSnapshot = {
  value: StoredEnvelope | null;
  etag: string | null;
};

type ConditionalBlobStore = Pick<Store, "getWithMetadata" | "setJSON">;

type RepositoryOptions = {
  store: ConditionalBlobStore;
  encryptionKey: string | undefined;
  now?: () => number;
  wait?: (milliseconds: number) => Promise<void>;
  operationTimeoutMs?: number;
};

export type AuthorizationTransaction = {
  read(): Promise<TikTokAuthorization | null>;
  save(authorization: TikTokAuthorization): Promise<void>;
  registerOAuthState(hash: string, expiresAt: number, environment?: TikTokOAuthEnvironment): Promise<void>;
  consumeOAuthState(hash: string): Promise<TikTokOAuthEnvironment | null>;
};

function parseEncryptionKey(value: string | undefined): Buffer {
  if (!value) throw new TikTokAuthStoreError("MISSING_ENCRYPTION_KEY");
  let key: Buffer;
  if (/^[a-fA-F0-9]{64}$/.test(value)) {
    key = Buffer.from(value, "hex");
  } else if (/^[A-Za-z0-9_-]{43}$/.test(value)) {
    key = Buffer.from(value, "base64url");
  } else {
    throw new TikTokAuthStoreError("INVALID_ENCRYPTION_KEY");
  }
  if (key.byteLength !== 32 || (!/^[a-fA-F0-9]{64}$/.test(value) && key.toString("base64url") !== value)) {
    throw new TikTokAuthStoreError("INVALID_ENCRYPTION_KEY");
  }
  return key;
}

export function isValidTikTokEncryptionKey(value: string | undefined): boolean {
  try {
    parseEncryptionKey(value);
    return true;
  } catch {
    return false;
  }
}

function validateAuthorization(value: TikTokAuthorization): void {
  if (
    !value ||
    typeof value.accessToken !== "string" || value.accessToken.length === 0 ||
    typeof value.refreshToken !== "string" || value.refreshToken.length === 0 ||
    !Number.isSafeInteger(value.accessTokenExpiresAt) ||
    !Number.isSafeInteger(value.refreshTokenExpiresAt) ||
    typeof value.openId !== "string" || value.openId.length === 0 ||
    !Array.isArray(value.scopes) || value.scopes.some((scope) => typeof scope !== "string")
  ) {
    throw new TikTokAuthStoreError("INVALID_AUTHORIZATION");
  }
}

function seal(authorization: TikTokAuthorization, key: Buffer): EncryptedAuthorization {
  validateAuthorization(authorization);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(authorization), "utf8"),
    cipher.final(),
  ]);

  return {
    version: 1,
    iv: iv.toString("base64url"),
    ciphertext: ciphertext.toString("base64url"),
    tag: cipher.getAuthTag().toString("base64url"),
  };
}

function unseal(value: EncryptedAuthorization, key: Buffer): TikTokAuthorization {
  try {
    if (value.version !== 1) throw new Error();
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(value.iv, "base64url"));
    decipher.setAuthTag(Buffer.from(value.tag, "base64url"));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(value.ciphertext, "base64url")),
      decipher.final(),
    ]).toString("utf8");
    const authorization = JSON.parse(plaintext) as TikTokAuthorization;
    validateAuthorization(authorization);
    return authorization;
  } catch {
    throw new TikTokAuthStoreError("CORRUPT_AUTHORIZATION_STORE");
  }
}

function validateEnvelope(value: unknown): StoredEnvelope {
  if (!value || typeof value !== "object") {
    throw new TikTokAuthStoreError("CORRUPT_AUTHORIZATION_STORE");
  }

  const envelope = value as Partial<StoredEnvelope>;
  const authValid = envelope.authorization === null || (
    !!envelope.authorization && envelope.authorization.version === 1 &&
    typeof envelope.authorization.iv === "string" &&
    typeof envelope.authorization.ciphertext === "string" &&
    typeof envelope.authorization.tag === "string"
  );
  const lockValid = envelope.lease === null || (
    !!envelope.lease && typeof envelope.lease.owner === "string" &&
    Number.isSafeInteger(envelope.lease.expiresAt)
  );
  const states = envelope.pendingOAuthStates ?? [];
  const statesValid = Array.isArray(states) && states.length <= MAX_PENDING_OAUTH_STATES && states.every((state) =>
    !!state && typeof state === "object" && /^[a-f0-9]{64}$/.test(state.hash) &&
    Number.isSafeInteger(state.expiresAt) && state.expiresAt > 0 &&
    (state.environment === undefined || state.environment === "production" || state.environment === "sandbox")
  );

  if (envelope.version !== 1 || !authValid || !lockValid || !statesValid) {
    throw new TikTokAuthStoreError("CORRUPT_AUTHORIZATION_STORE");
  }
  return { ...envelope, pendingOAuthStates: states } as StoredEnvelope;
}

function waitFor(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function timeoutResponse(): Response {
  return new Response(null, { status: 408, statusText: "Request Timeout" });
}

/**
 * Netlify Blobs retries network errors and 5xx responses internally. Returning
 * a non-retryable response for those failures keeps its retry loop from
 * exceeding the repository's operation budget. The supplied signal still
 * reaches the actual fetch so the network request is actively canceled.
 */
export function createTikTokBlobsFetch(
  fetchImplementation: typeof fetch = globalThis.fetch,
): typeof fetch {
  return async (input, init) => {
    const budget = blobOperationContext.getStore();
    if (!budget || budget.controller.signal.aborted || Date.now() >= budget.deadline) {
      return timeoutResponse();
    }

    const controller = new AbortController();
    const abortFromBudget = () => controller.abort();
    const upstreamSignal = init?.signal;
    const abortFromUpstream = () => controller.abort();
    if (budget.controller.signal.aborted || upstreamSignal?.aborted) controller.abort();
    budget.controller.signal.addEventListener("abort", abortFromBudget, { once: true });
    upstreamSignal?.addEventListener("abort", abortFromUpstream, { once: true });

    let abortListener: (() => void) | undefined;
    const aborted = new Promise<Response>((resolve) => {
      abortListener = () => resolve(timeoutResponse());
      if (controller.signal.aborted) abortListener();
      else controller.signal.addEventListener("abort", abortListener, { once: true });
    });
    let retainAbortListeners = false;
    const removeAbortListeners = () => {
      budget.controller.signal.removeEventListener("abort", abortFromBudget);
      upstreamSignal?.removeEventListener("abort", abortFromUpstream);
      if (abortListener) controller.signal.removeEventListener("abort", abortListener);
    };

    try {
      const response = await Promise.race([
        fetchImplementation(input, { ...init, signal: controller.signal }),
        aborted,
      ]);
      if (controller.signal.aborted) {
        void response.body?.cancel().catch(() => undefined);
        return timeoutResponse();
      }
      if (response.status === 403 || response.status === 429 || response.status >= 500) {
        void response.body?.cancel().catch(() => undefined);
        return timeoutResponse();
      }
      if (!response.body) return response;

      // Keep the abort signal connected after headers arrive. Netlify Blobs
      // reads the response body after fetch() resolves, and that work is part
      // of the same total operation budget.
      const reader = response.body.getReader();
      const body = new ReadableStream<Uint8Array>({
        async pull(streamController) {
          try {
            const chunk = await reader.read();
            if (chunk.done) {
              streamController.close();
              removeAbortListeners();
            } else {
              streamController.enqueue(chunk.value);
            }
          } catch (error) {
            streamController.error(error);
            removeAbortListeners();
          }
        },
        async cancel(reason) {
          try {
            await reader.cancel(reason);
          } finally {
            removeAbortListeners();
          }
        },
      });
      retainAbortListeners = true;
      return new Response(body, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    } catch {
      // A thrown fetch error would trigger the SDK's own retry-and-sleep path.
      return timeoutResponse();
    } finally {
      if (!retainAbortListeners) removeAbortListeners();
    }
  };
}

function isBudgetExpired(budget: BlobOperationBudget | undefined): boolean {
  return !!budget && (budget.controller.signal.aborted || Date.now() >= budget.deadline);
}

function throwIfBudgetExpired(): void {
  if (isBudgetExpired(blobOperationContext.getStore())) {
    throw new TikTokAuthStoreError("AUTHORIZATION_STORE_TIMEOUT");
  }
}

async function withBlobOperationBudget<T>(
  operation: () => Promise<T>,
  timeoutMs: number,
): Promise<T> {
  const inheritedBudget = blobOperationContext.getStore();
  if (inheritedBudget) {
    throwIfBudgetExpired();
    return operation();
  }

  const controller = new AbortController();
  const budget: BlobOperationBudget = {
    deadline: Date.now() + timeoutMs,
    controller,
  };
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await blobOperationContext.run(budget, operation);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Creates the server-side authorization store. Dependency injection keeps the
 * cryptography, conditional writes, and lock behavior testable without Netlify
 * credentials or real TikTok tokens.
 */
export function createTikTokAuthorizationRepository(options: RepositoryOptions) {
  const encryptionKey = parseEncryptionKey(options.encryptionKey);
  const now = options.now ?? Date.now;
  const wait = options.wait ?? waitFor;
  const operationTimeoutMs = options.operationTimeoutMs ?? BLOBS_OPERATION_TIMEOUT_MS;

  function storageFailure(): TikTokAuthStoreError {
    return isBudgetExpired(blobOperationContext.getStore())
      ? new TikTokAuthStoreError("AUTHORIZATION_STORE_TIMEOUT")
      : new TikTokAuthStoreError("AUTHORIZATION_STORE_UNAVAILABLE");
  }

  async function readSnapshot(): Promise<BlobSnapshot> {
    throwIfBudgetExpired();
    try {
      const result = await options.store.getWithMetadata(BLOB_KEY, {
        type: "json",
        consistency: "strong",
      });
      throwIfBudgetExpired();
      if (!result) return { value: null, etag: null };
      return {
        value: validateEnvelope(result.data),
        etag: result.etag ?? null,
      };
    } catch (error) {
      if (error instanceof TikTokAuthStoreError) throw error;
      throw storageFailure();
    }
  }

  async function conditionalWrite(
    envelope: StoredEnvelope,
    etag: string | null,
  ): Promise<string | null> {
    throwIfBudgetExpired();
    try {
      const result = await options.store.setJSON(BLOB_KEY, envelope, etag
        ? { onlyIfMatch: etag }
        : { onlyIfNew: true });
      throwIfBudgetExpired();
      return result.modified ? result.etag ?? null : null;
    } catch {
      throw storageFailure();
    }
  }

  async function read(): Promise<TikTokAuthorization | null> {
    return withBlobOperationBudget(async () => {
      const snapshot = await readSnapshot();
      return snapshot.value?.authorization
        ? unseal(snapshot.value.authorization, encryptionKey)
        : null;
    }, operationTimeoutMs);
  }

  async function withLock<T>(operation: (transaction: AuthorizationTransaction) => Promise<T>): Promise<T> {
    return withBlobOperationBudget(async () => {
    const owner = randomUUID();
    let locked: BlobSnapshot | null = null;

    for (let attempt = 0; attempt < LOCK_WAIT_ATTEMPTS; attempt += 1) {
      throwIfBudgetExpired();
      const current = await readSnapshot();
      if (current.value?.lease && current.value.lease.expiresAt > now()) {
        const budget = blobOperationContext.getStore();
        const remainingMs = budget ? Math.max(0, budget.deadline - Date.now()) : LOCK_WAIT_MS;
        await wait(Math.min(LOCK_WAIT_MS, remainingMs));
        throwIfBudgetExpired();
        continue;
      }

      const envelope: StoredEnvelope = {
        version: 1,
        authorization: current.value?.authorization ?? null,
        lease: { owner, expiresAt: now() + LOCK_LEASE_MS },
        pendingOAuthStates: current.value?.pendingOAuthStates ?? [],
      };
      const etag = await conditionalWrite(envelope, current.etag);
      if (etag) {
        locked = { value: envelope, etag };
        break;
      }
      const budget = blobOperationContext.getStore();
      const remainingMs = budget ? Math.max(0, budget.deadline - Date.now()) : LOCK_WAIT_MS;
      await wait(Math.min(LOCK_WAIT_MS, remainingMs));
      throwIfBudgetExpired();
    }

    if (!locked?.etag) throw new TikTokAuthStoreError("AUTHORIZATION_LOCK_TIMEOUT");

    async function readLockedSnapshot(): Promise<{ value: StoredEnvelope; etag: string }> {
      const current = await readSnapshot();
      if (
        !current.value || current.value.lease?.owner !== owner ||
        current.value.lease.expiresAt <= now() || !current.etag
      ) {
        throw new TikTokAuthStoreError("AUTHORIZATION_LOCK_LOST");
      }
      return { value: current.value, etag: current.etag };
    }

    async function writeLockedSnapshot(
      current: { value: StoredEnvelope; etag: string },
      next: StoredEnvelope,
    ): Promise<void> {
      const etag = await conditionalWrite(next, current.etag);
      if (!etag) throw new TikTokAuthStoreError("AUTHORIZATION_LOCK_LOST");
      locked = { value: next, etag };
    }

    const transaction: AuthorizationTransaction = {
      read: async () => locked?.value?.authorization
        ? unseal(locked.value.authorization, encryptionKey)
        : null,
      save: async (authorization) => {
        validateAuthorization(authorization);
        const current = await readLockedSnapshot();
        const next: StoredEnvelope = {
          ...current.value,
          authorization: seal(authorization, encryptionKey),
        };
        await writeLockedSnapshot(current, next);
      },
      registerOAuthState: async (hash, expiresAt, environment = "production") => {
        if (!/^[a-f0-9]{64}$/.test(hash) || !Number.isSafeInteger(expiresAt) || expiresAt <= now()) {
          throw new TikTokAuthStoreError("INVALID_OAUTH_STATE");
        }
        const current = await readLockedSnapshot();
        const timestamp = now();
        const pending = (current.value.pendingOAuthStates ?? [])
          .filter((state) => state.expiresAt > timestamp);
        if (pending.some((state) => state.hash === hash)) {
          throw new TikTokAuthStoreError("INVALID_OAUTH_STATE");
        }
        if (pending.length >= MAX_PENDING_OAUTH_STATES) {
          throw new TikTokAuthStoreError("OAUTH_STATE_CAPACITY");
        }
        await writeLockedSnapshot(current, {
          ...current.value,
          pendingOAuthStates: [...pending, { hash, expiresAt, environment }],
        });
      },
      consumeOAuthState: async (hash) => {
        if (!/^[a-f0-9]{64}$/.test(hash)) throw new TikTokAuthStoreError("INVALID_OAUTH_STATE");
        const current = await readLockedSnapshot();
        const timestamp = now();
        const pending = current.value.pendingOAuthStates ?? [];
        const matched = pending.find((state) => state.hash === hash && state.expiresAt > timestamp);
        const remaining = pending.filter((state) => state.expiresAt > timestamp && state.hash !== hash);
        if (remaining.length !== pending.length) {
          await writeLockedSnapshot(current, {
            ...current.value,
            pendingOAuthStates: remaining,
          });
        }
        return matched ? (matched.environment ?? "production") : null;
      },
    };

    let operationResult!: T;
    let operationError: unknown;
    try {
      operationResult = await operation(transaction);
    } catch (error) {
      operationError = error;
    }

    try {
      const current = await readSnapshot();
      if (
        current.value?.lease?.owner === owner && current.etag &&
        current.value.lease.expiresAt > now()
      ) {
        const released: StoredEnvelope = { ...current.value, lease: null };
        const releasedEtag = await conditionalWrite(released, current.etag);
        if (!releasedEtag) throw new TikTokAuthStoreError("AUTHORIZATION_LOCK_LOST");
      }
    } catch (error) {
      if (operationError === undefined) {
        if (error instanceof TikTokAuthStoreError) throw error;
        throw new TikTokAuthStoreError("AUTHORIZATION_STORE_UNAVAILABLE");
      }
    }

    if (operationError instanceof TikTokAuthStoreError && (
      operationError.code === "AUTHORIZATION_STORE_TIMEOUT" ||
      operationError.code === "AUTHORIZATION_STORE_UNAVAILABLE"
    )) throw operationError;
    if (operationError !== undefined) throw new TikTokAuthStoreError("AUTHORIZATION_UPDATE_FAILED");
    return operationResult;
    }, operationTimeoutMs);
  }

  return { read, withLock };
}

/** Uses Netlify's site-wide store, which is shared across deploys. */
export function getTikTokAuthorizationRepository(environment: TikTokOAuthEnvironment = "production") {
  const sandbox = environment === "sandbox";
  const encryptionKey = parseEncryptionKey(sandbox
    ? process.env.TIKTOK_SANDBOX_TOKEN_ENCRYPTION_KEY
    : process.env.TIKTOK_TOKEN_ENCRYPTION_KEY);
  let store: Store;
  try {
    store = getStore({
      name: sandbox ? SANDBOX_STORE_NAME : STORE_NAME,
      consistency: "strong",
      fetch: createTikTokBlobsFetch(),
    });
  } catch {
    throw new TikTokAuthStoreError("AUTHORIZATION_STORE_UNAVAILABLE");
  }
  return createTikTokAuthorizationRepository({ store, encryptionKey: encryptionKey.toString("base64url") });
}
