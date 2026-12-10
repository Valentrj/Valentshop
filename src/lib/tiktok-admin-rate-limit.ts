import "server-only";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac } from "node:crypto";
import { getStore, type Store } from "@netlify/blobs";

const STORE_NAME = "valent-admin-auth";
const STORE_KEY = "login-attempts-v1";
const WINDOW_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const MAX_TRACKED_CLIENTS = 512;
const MAX_WRITE_ATTEMPTS = 20;
const BLOBS_REQUEST_TIMEOUT_MS = 8_000;
const RETRYABLE_HTTP_STATUS = (status: number) => status === 429 || status === 403 || status >= 500;

type Attempt = {
  windowStartedAt: number;
  count: number;
};

type AttemptEnvelope = {
  version: 1;
  attempts: Record<string, Attempt>;
};

type AttemptSnapshot = {
  envelope: AttemptEnvelope;
  etag: string | null;
};

type RateLimitStore = Pick<Store, "getWithMetadata" | "setJSON">;
type BlobsRequestScope = { controller: AbortController; deadlineAt: number };

export function createBlobsRequestGuard(
  timeoutMs = BLOBS_REQUEST_TIMEOUT_MS,
  fetchImplementation: typeof fetch = globalThis.fetch,
) {
  const context = new AsyncLocalStorage<BlobsRequestScope>();
  let scope: BlobsRequestScope | null = null;
  let timeout: ReturnType<typeof setTimeout> | null = null;

  function getScope(): BlobsRequestScope {
    if (!scope) {
      const controller = new AbortController();
      scope = { controller, deadlineAt: Date.now() + timeoutMs };
      timeout = setTimeout(() => controller.abort(), timeoutMs);
    }
    return scope;
  }

  async function run<T>(operation: () => Promise<T>): Promise<T> {
    const current = getScope();
    if (current.controller.signal.aborted) throw new AdminRateLimitError();

    let onAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(new AdminRateLimitError());
      current.controller.signal.addEventListener("abort", onAbort, { once: true });
    });
    const pending = context.run(current, operation);
    try {
      return await Promise.race([pending, aborted]);
    } finally {
      if (onAbort) current.controller.signal.removeEventListener("abort", onAbort);
    }
  }

  const fetchWithDeadline: typeof fetch = async (input, init) => {
    const current = context.getStore();
    if (!current) return fetchImplementation(input, init);
    if (current.controller.signal.aborted || Date.now() >= current.deadlineAt) {
      return new Response(null, { status: 408 });
    }

    try {
      const signal = init?.signal
        ? AbortSignal.any([current.controller.signal, init.signal])
        : current.controller.signal;
      const response = await fetchImplementation(input, { ...init, signal });
      if (current.controller.signal.aborted || RETRYABLE_HTTP_STATUS(response.status)) {
        void response.body?.cancel().catch(() => undefined);
        // 408 is deliberately non-retryable in the Netlify Blobs SDK.
        return new Response(null, { status: 408 });
      }
      return response;
    } catch {
      // Return a non-retryable response so transient network failures fail closed
      // immediately instead of entering the SDK's multi-second retry cycle.
      return new Response(null, { status: 408 });
    }
  };

  function close() {
    if (timeout) clearTimeout(timeout);
    if (scope && !scope.controller.signal.aborted) scope.controller.abort();
  }

  return { fetch: fetchWithDeadline, run, close };
}

export class AdminRateLimitError extends Error {
  constructor() {
    super("Administrative login rate limiting is temporarily unavailable.");
    this.name = "AdminRateLimitError";
  }
}

function emptyEnvelope(): AttemptEnvelope {
  return { version: 1, attempts: {} };
}

function parseEnvelope(value: unknown): AttemptEnvelope {
  if (!value || typeof value !== "object") throw new AdminRateLimitError();
  const envelope = value as Partial<AttemptEnvelope>;
  if (
    envelope.version !== 1 || !envelope.attempts ||
    typeof envelope.attempts !== "object" || Array.isArray(envelope.attempts)
  ) {
    throw new AdminRateLimitError();
  }

  const entries = Object.entries(envelope.attempts);
  if (entries.length > MAX_TRACKED_CLIENTS) throw new AdminRateLimitError();
  for (const [key, attempt] of entries) {
    if (
      !/^[A-Za-z0-9_-]{43}$/.test(key) || !attempt || typeof attempt !== "object" ||
      !Number.isSafeInteger(attempt.windowStartedAt) ||
      !Number.isSafeInteger(attempt.count) ||
      attempt.count < 1 || attempt.count > MAX_ATTEMPTS
    ) {
      throw new AdminRateLimitError();
    }
  }
  return envelope as AttemptEnvelope;
}

export function createPersistentAdminRateLimiter(options: {
  store: RateLimitStore;
  pepper: Buffer;
  now?: () => number;
  requestGuard?: ReturnType<typeof createBlobsRequestGuard>;
}) {
  const now = options.now ?? Date.now;
  const runWithDeadline = options.requestGuard?.run ?? ((operation) => operation());

  async function readSnapshot(): Promise<AttemptSnapshot> {
    try {
      const result = await options.store.getWithMetadata(STORE_KEY, {
        type: "json",
        consistency: "strong",
      });
      return result
        ? { envelope: parseEnvelope(result.data), etag: result.etag ?? null }
        : { envelope: emptyEnvelope(), etag: null };
    } catch {
      throw new AdminRateLimitError();
    }
  }

  function getClientKey(clientAddress: string): string {
    return createHmac("sha256", options.pepper)
      .update("valent-admin-rate-limit-v1\0", "utf8")
      .update(clientAddress || "unknown", "utf8")
      .digest("base64url");
  }

  function resultFor(current: Attempt | undefined, timestamp: number) {
    if (current && current.count >= MAX_ATTEMPTS) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((current.windowStartedAt + WINDOW_MS - timestamp) / 1000)),
      };
    }
    return { allowed: true, retryAfterSeconds: 0 };
  }

  async function check(clientAddress: string): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
    return runWithDeadline(async () => {
      const snapshot = await readSnapshot();
      const timestamp = now();
      const current = snapshot.envelope.attempts[getClientKey(clientAddress)];
      return current && current.windowStartedAt + WINDOW_MS <= timestamp
        ? { allowed: true, retryAfterSeconds: 0 }
        : resultFor(current, timestamp);
    });
  }

  async function recordFailure(clientAddress: string): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
    return runWithDeadline(async () => {
      const clientKey = getClientKey(clientAddress);

      for (let writeAttempt = 0; writeAttempt < MAX_WRITE_ATTEMPTS; writeAttempt += 1) {
        const snapshot = await readSnapshot();
        const timestamp = now();
        const attempts: Record<string, Attempt> = {};

        for (const [key, attempt] of Object.entries(snapshot.envelope.attempts)) {
          if (attempt.windowStartedAt + WINDOW_MS > timestamp) attempts[key] = attempt;
        }

        const current = attempts[clientKey];
        const currentResult = resultFor(current, timestamp);
        if (!currentResult.allowed) return currentResult;

        if (!current && Object.keys(attempts).length >= MAX_TRACKED_CLIENTS) {
          throw new AdminRateLimitError();
        }

        attempts[clientKey] = current
          ? { ...current, count: current.count + 1 }
          : { windowStartedAt: timestamp, count: 1 };

        const next: AttemptEnvelope = { version: 1, attempts };
        try {
          const result = await options.store.setJSON(STORE_KEY, next, snapshot.etag
            ? { onlyIfMatch: snapshot.etag }
            : { onlyIfNew: true });
          if (result.modified) return currentResult;
        } catch {
          throw new AdminRateLimitError();
        }
      }

      throw new AdminRateLimitError();
    });
  }

  return { check, recordFailure, close: () => options.requestGuard?.close() };
}

export function getPersistentAdminRateLimiter(pepper: Buffer) {
  if (pepper.byteLength !== 32) throw new AdminRateLimitError();
  const requestGuard = createBlobsRequestGuard();
  try {
    const store = getStore({ name: STORE_NAME, fetch: requestGuard.fetch });
    return createPersistentAdminRateLimiter({
      store,
      pepper,
      requestGuard,
    });
  } catch {
    requestGuard.close();
    throw new AdminRateLimitError();
  }
}
