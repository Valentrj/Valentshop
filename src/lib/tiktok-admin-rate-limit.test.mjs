import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import {
  AdminRateLimitError,
  createPersistentAdminRateLimiter,
} from "./tiktok-admin-rate-limit.ts";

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

test("successful logins do not consume attempts; only failures count and expire", async () => {
  const store = new MemoryBlobStore();
  let now = 1_900_000_000_000;
  const options = { store, pepper, now: () => now };
  const first = createPersistentAdminRateLimiter(options);
  const second = createPersistentAdminRateLimiter(options);

  for (let login = 0; login < 8; login += 1) {
    assert.deepEqual(await first.check("203.0.113.9"), { allowed: true, retryAfterSeconds: 0 });
    // A successful password check does not call recordFailure.
  }
  assert.equal(store.value, null);

  for (let attempt = 0; attempt < 5; attempt += 1) {
    assert.deepEqual(await first.check("203.0.113.9"), { allowed: true, retryAfterSeconds: 0 });
    assert.deepEqual(await first.recordFailure("203.0.113.9"), { allowed: true, retryAfterSeconds: 0 });
  }
  const blocked = await second.check("203.0.113.9");
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterSeconds > 0);

  now += 15 * 60 * 1_000;
  assert.deepEqual(await second.check("203.0.113.9"), { allowed: true, retryAfterSeconds: 0 });
  assert.deepEqual(await second.recordFailure("203.0.113.9"), { allowed: true, retryAfterSeconds: 0 });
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
