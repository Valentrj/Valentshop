import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import {
  AdminRateLimitError,
  createBlobsRequestGuard,
  createPersistentAdminRateLimiter,
} from "./tiktok-admin-rate-limit.ts";
import { verifyAdminPassword } from "./tiktok-admin-auth.ts";

class MemoryBlobStore {
  value = null;
  sequence = 0;

  async getWithMetadata() {
    return this.value
      ? { data: structuredClone(this.value.data), etag: this.value.etag, metadata: {} }
      : null;
  }

  async setJSON(_key, data, conditions) {
    if (conditions?.onlyIfNew && this.value) return { modified: false };
    if (conditions?.onlyIfMatch && this.value?.etag !== conditions.onlyIfMatch) return { modified: false };
    this.sequence += 1;
    const etag = `etag-${this.sequence}`;
    this.value = { data: structuredClone(data), etag };
    return { modified: true, etag };
  }
}

const pepper = randomBytes(32);
const expectedPassword = "correct-admin-password-with-32-chars";

async function simulateLogin(password, limiter, address) {
  const current = await limiter.check(address);
  if (!current.allowed) return 429;
  if (verifyAdminPassword(password, expectedPassword)) return 200;
  const recorded = await limiter.recordFailure(address);
  return recorded.allowed ? 401 : 429;
}

test("successful logins do not consume attempts; only failures count and expire", async () => {
  const store = new MemoryBlobStore();
  let now = 1_900_000_000_000;
  const options = { store, pepper, now: () => now };
  const first = createPersistentAdminRateLimiter(options);
  const second = createPersistentAdminRateLimiter(options);

  for (let login = 0; login < 8; login += 1) {
    assert.equal(await simulateLogin(expectedPassword, first, "203.0.113.9"), 200);
  }
  assert.equal(store.value, null);

  for (let attempt = 0; attempt < 5; attempt += 1) {
    assert.equal(await simulateLogin("wrong-admin-password", first, "203.0.113.9"), 401);
  }
  assert.equal(await simulateLogin(expectedPassword, second, "203.0.113.9"), 429);

  now += 15 * 60 * 1_000;
  assert.equal(await simulateLogin(expectedPassword, second, "203.0.113.9"), 200);
  assert.equal(await simulateLogin("wrong-admin-password", second, "203.0.113.9"), 401);
});

test("conditional writes cap concurrent failed logins", async () => {
  const store = new MemoryBlobStore();
  const limiter = createPersistentAdminRateLimiter({ store, pepper });
  const prechecks = await Promise.all(Array.from({ length: 10 }, () => limiter.check("198.51.100.4")));
  assert.equal(prechecks.filter((attempt) => attempt.allowed).length, 10);
  const attempts = await Promise.all(Array.from({ length: 10 }, () => limiter.recordFailure("198.51.100.4")));
  assert.equal(attempts.filter((attempt) => attempt.allowed).length, 5);
  assert.equal(attempts.filter((attempt) => !attempt.allowed).length, 5);
  assert.equal((await limiter.check("198.51.100.4")).allowed, false);
});

test("storage failures deny both login checks and failed-attempt recording", async () => {
  const unavailableStore = {
    async getWithMetadata() { throw new Error("offline"); },
    async setJSON() { throw new Error("offline"); },
  };
  const failClosed = createPersistentAdminRateLimiter({ store: unavailableStore, pepper });
  await assert.rejects(failClosed.check("203.0.113.10"), AdminRateLimitError);
  await assert.rejects(failClosed.recordFailure("203.0.113.10"), AdminRateLimitError);
});

test("a slow Blob read is actively aborted within the shared request budget", async () => {
  let aborted = false;
  const guard = createBlobsRequestGuard(40, async (_input, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener("abort", () => {
      aborted = true;
      reject(new DOMException("aborted", "AbortError"));
    }, { once: true });
  }));
  const store = {
    async getWithMetadata() {
      const response = await guard.fetch("https://blobs.invalid/read");
      if (!response.ok) throw new Error("Blob read failed");
      return null;
    },
    async setJSON() { throw new Error("unexpected write"); },
  };
  const limiter = createPersistentAdminRateLimiter({ store, pepper, requestGuard: guard });
  const started = performance.now();
  await assert.rejects(limiter.check("203.0.113.20"), AdminRateLimitError);
  assert.equal(aborted, true);
  assert.ok(performance.now() - started < 500);
  limiter.close();
});

test("a slow conditional write is aborted and cannot update the mock store afterward", async () => {
  let aborted = false;
  let value = null;
  const guard = createBlobsRequestGuard(40, async (input, init) => {
    if (init.method === "GET") return new Response(null, { status: 200 });
    return new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => {
        aborted = true;
        reject(new DOMException("aborted", "AbortError"));
      }, { once: true });
    });
  });
  const store = {
    async getWithMetadata() {
      const response = await guard.fetch("https://blobs.invalid/read", { method: "GET" });
      if (!response.ok) throw new Error("Blob read failed");
      return value;
    },
    async setJSON(_key, data, conditions) {
      const response = await guard.fetch("https://blobs.invalid/write", { method: "PUT" });
      if (!response.ok) throw new Error("Blob write failed");
      if (conditions?.onlyIfNew && value) return { modified: false };
      value = { data: structuredClone(data), etag: "etag-next" };
      return { modified: true, etag: "etag-next" };
    },
  };
  const limiter = createPersistentAdminRateLimiter({ store, pepper, requestGuard: guard });
  await assert.rejects(limiter.recordFailure("203.0.113.21"), AdminRateLimitError);
  assert.equal(aborted, true);
  assert.equal(value, null);
  limiter.close();
});

test("transient Blob errors are not retried by the SDK wrapper", async () => {
  let fetches = 0;
  const guard = createBlobsRequestGuard(1_000, async () => {
    fetches += 1;
    return new Response(null, { status: 503 });
  });
  const store = {
    async getWithMetadata() {
      const response = await guard.fetch("https://blobs.invalid/read");
      if (!response.ok) throw new Error("Blob read failed");
      return null;
    },
    async setJSON() { throw new Error("unexpected write"); },
  };
  const limiter = createPersistentAdminRateLimiter({ store, pepper, requestGuard: guard });
  await assert.rejects(limiter.check("203.0.113.22"), AdminRateLimitError);
  assert.equal(fetches, 1);
  limiter.close();
});

test("ETag conflicts stop at the finite retry cap and fail closed", async () => {
  let reads = 0;
  let writes = 0;
  const conflictStore = {
    async getWithMetadata() { reads += 1; return null; },
    async setJSON() { writes += 1; return { modified: false }; },
  };
  const limiter = createPersistentAdminRateLimiter({ store: conflictStore, pepper });
  await assert.rejects(limiter.recordFailure("203.0.113.23"), AdminRateLimitError);
  assert.equal(reads, 20);
  assert.equal(writes, 20);
});
