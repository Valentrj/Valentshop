import "server-only";
import { getStore, type Store } from "@netlify/blobs";
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";

const STORE_NAME = "valent-tiktok-auth";
const BLOB_KEY = "authorization-v1";
const LOCK_LEASE_MS = 45_000;
const LOCK_WAIT_ATTEMPTS = 60;
const LOCK_WAIT_MS = 100;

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
  | "AUTHORIZATION_UPDATE_FAILED"
  | "AUTHORIZATION_LOCK_TIMEOUT"
  | "AUTHORIZATION_LOCK_LOST";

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
  AUTHORIZATION_UPDATE_FAILED: "TikTok authorization update failed; stored authorization was preserved.",
  AUTHORIZATION_LOCK_TIMEOUT: "TikTok authorization is currently being updated; retry shortly.",
  AUTHORIZATION_LOCK_LOST: "TikTok authorization update lost its storage lock; no overwrite was applied.",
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

type StoredEnvelope = {
  version: 1;
  authorization: EncryptedAuthorization | null;
  lease: Lease | null;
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
};

export type AuthorizationTransaction = {
  read(): Promise<TikTokAuthorization | null>;
  save(authorization: TikTokAuthorization): Promise<void>;
};

function parseEncryptionKey(value: string | undefined): Buffer {
  if (!value) throw new TikTokAuthStoreError("MISSING_ENCRYPTION_KEY");
  if (!/^[A-Za-z0-9_-]{43}$/.test(value)) {
    throw new TikTokAuthStoreError("INVALID_ENCRYPTION_KEY");
  }

  const key = Buffer.from(value, "base64url");
  if (key.byteLength !== 32) throw new TikTokAuthStoreError("INVALID_ENCRYPTION_KEY");
  return key;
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

  if (envelope.version !== 1 || !authValid || !lockValid) {
    throw new TikTokAuthStoreError("CORRUPT_AUTHORIZATION_STORE");
  }
  return envelope as StoredEnvelope;
}

function waitFor(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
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

  async function readSnapshot(): Promise<BlobSnapshot> {
    try {
      const result = await options.store.getWithMetadata(BLOB_KEY, {
        type: "json",
        consistency: "strong",
      });
      if (!result) return { value: null, etag: null };
      return {
        value: validateEnvelope(result.data),
        etag: result.etag ?? null,
      };
    } catch (error) {
      if (error instanceof TikTokAuthStoreError) throw error;
      throw new TikTokAuthStoreError("AUTHORIZATION_STORE_UNAVAILABLE");
    }
  }

  async function conditionalWrite(
    envelope: StoredEnvelope,
    etag: string | null,
  ): Promise<string | null> {
    try {
      const result = await options.store.setJSON(BLOB_KEY, envelope, etag
        ? { onlyIfMatch: etag }
        : { onlyIfNew: true });
      return result.modified ? result.etag ?? null : null;
    } catch {
      throw new TikTokAuthStoreError("AUTHORIZATION_STORE_UNAVAILABLE");
    }
  }

  async function read(): Promise<TikTokAuthorization | null> {
    const snapshot = await readSnapshot();
    return snapshot.value?.authorization
      ? unseal(snapshot.value.authorization, encryptionKey)
      : null;
  }

  async function withLock<T>(operation: (transaction: AuthorizationTransaction) => Promise<T>): Promise<T> {
    const owner = randomUUID();
    let locked: BlobSnapshot | null = null;

    for (let attempt = 0; attempt < LOCK_WAIT_ATTEMPTS; attempt += 1) {
      const current = await readSnapshot();
      if (current.value?.lease && current.value.lease.expiresAt > now()) {
        await wait(LOCK_WAIT_MS);
        continue;
      }

      const envelope: StoredEnvelope = {
        version: 1,
        authorization: current.value?.authorization ?? null,
        lease: { owner, expiresAt: now() + LOCK_LEASE_MS },
      };
      const etag = await conditionalWrite(envelope, current.etag);
      if (etag) {
        locked = { value: envelope, etag };
        break;
      }
      await wait(LOCK_WAIT_MS);
    }

    if (!locked?.etag) throw new TikTokAuthStoreError("AUTHORIZATION_LOCK_TIMEOUT");

    const transaction: AuthorizationTransaction = {
      read: async () => locked?.value?.authorization
        ? unseal(locked.value.authorization, encryptionKey)
        : null,
      save: async (authorization) => {
        validateAuthorization(authorization);
        const current = await readSnapshot();
        if (
          !current.value || current.value.lease?.owner !== owner ||
          current.value.lease.expiresAt <= now() || !current.etag
        ) {
          throw new TikTokAuthStoreError("AUTHORIZATION_LOCK_LOST");
        }

        const next: StoredEnvelope = {
          ...current.value,
          authorization: seal(authorization, encryptionKey),
        };
        const etag = await conditionalWrite(next, current.etag);
        if (!etag) throw new TikTokAuthStoreError("AUTHORIZATION_LOCK_LOST");
        locked = { value: next, etag };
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

    if (operationError !== undefined) throw new TikTokAuthStoreError("AUTHORIZATION_UPDATE_FAILED");
    return operationResult;
  }

  return { read, withLock };
}

/** Uses Netlify's site-wide store, which is shared across deploys. */
export function getTikTokAuthorizationRepository() {
  const encryptionKey = parseEncryptionKey(process.env.TIKTOK_TOKEN_ENCRYPTION_KEY);
  let store: Store;
  try {
    store = getStore({ name: STORE_NAME, consistency: "strong" });
  } catch {
    throw new TikTokAuthStoreError("AUTHORIZATION_STORE_UNAVAILABLE");
  }
  return createTikTokAuthorizationRepository({ store, encryptionKey: encryptionKey.toString("base64url") });
}
