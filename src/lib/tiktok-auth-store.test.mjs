import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { getStore } from "@netlify/blobs";
import {
  createTikTokBlobsFetch,
  createTikTokAuthorizationRepository,
  TikTokAuthStoreError,
} from "./tiktok-auth-store.ts";

class MemoryBlobStore {
  value = null;
  sequence = 0;

  async getWithMetadata() {
    return this.value ? { data: structuredClone(this.value.data), etag: this.value.etag, metadata: {} } : null;
  }

  async setJSON(_key, data, conditions) {
    if (conditions?.onlyIfNew && this.value) return { modified: false };
    if (conditions?.onlyIfMatch && this.value?.etag !== conditions.onlyIfMatch) return { modified: false };
    this.sequence += 1;
    const etag = `etag-${this.sequence}`;
    this.value = { data: structuredClone(data), etag };
    return { modified: true, etag };
  }

  inspect() {
    return this.value ? structuredClone(this.value.data) : null;
  }
}

class FetchBackedBlobStore {
  value = null;
  sequence = 0;
  writeCalls = 0;
  forcedConflicts = 0;
  delayedReads = new Map();
  delayedWrites = new Map();
  failingFetches = 0;
  fetchCalls = 0;
  slowReadBody = false;
  readBodyAborted = false;

  constructor() {
    this.fetch = createTikTokBlobsFetch(async (_input, init = {}) => {
      this.fetchCalls += 1;
      if (this.failingFetches > 0) {
        this.failingFetches -= 1;
        return new Response(null, { status: 503 });
      }
      const method = init.method ?? "GET";
      if (method === "GET") {
        const delay = this.delayedReads.get(1);
        if (delay) await this.delay(delay, init.signal);
        if (this.slowReadBody) {
          let streamController;
          const body = new ReadableStream({
            start(controller) {
              streamController = controller;
              controller.enqueue(new TextEncoder().encode("{"));
            },
          });
          init.signal?.addEventListener("abort", () => {
            this.readBodyAborted = true;
            streamController.error(new Error("body request aborted"));
          }, { once: true });
          return new Response(body, { headers: { "Content-Type": "application/json" } });
        }
        return Response.json({ value: this.value });
      }

      const writeNumber = ++this.writeCalls;
      const delay = this.delayedWrites.get(writeNumber);
      if (delay) await this.delay(delay, init.signal, delay.ignoreAbort);

      if (this.forcedConflicts > 0) {
        this.forcedConflicts -= 1;
        return Response.json({ modified: false });
      }
      const headers = new Headers(init.headers);
      if (headers.has("if-none-match") && this.value) {
        return Response.json({ modified: false });
      }
      if (headers.has("if-match") && headers.get("if-match") !== this.value?.etag) {
        return Response.json({ modified: false });
      }

      const etag = `fetch-etag-${++this.sequence}`;
      this.value = { data: JSON.parse(String(init.body)), etag };
      return Response.json({ modified: true, etag });
    });
  }

  delay({ ms, ignoreAbort = false }, signal) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        if (ignoreAbort) return;
        clearTimeout(timer);
        reject(new Error("request aborted"));
      };
      if (!ignoreAbort) signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  async getWithMetadata() {
    const response = await this.fetch("https://blobs.test/read", { method: "GET" });
    if (!response.ok) throw new Error("read failed");
    const result = await response.json();
    return result.value ? { data: result.value.data, etag: result.value.etag, metadata: {} } : null;
  }

  async setJSON(_key, data, conditions) {
    const headers = new Headers();
    if (conditions?.onlyIfMatch) headers.set("if-match", conditions.onlyIfMatch);
    if (conditions?.onlyIfNew) headers.set("if-none-match", "*");
    const response = await this.fetch("https://blobs.test/write", {
      method: "PUT",
      headers,
      body: JSON.stringify(data),
    });
    if (!response.ok) throw new Error("write failed");
    return response.json();
  }
}

const key = randomBytes(32).toString("base64url");

function authorization(accessToken, refreshToken = "refresh-secret") {
  return {
    accessToken,
    refreshToken,
    accessTokenExpiresAt: 1_900_000_000,
    refreshTokenExpiresAt: 2_000_000_000,
    openId: "test-open-id",
    scopes: ["user.info.basic", "video.list"],
  };
}

test("fails closed when encryption is not configured or malformed", () => {
  const store = new MemoryBlobStore();
  assert.throws(
    () => createTikTokAuthorizationRepository({ store, encryptionKey: undefined }),
    (error) => error instanceof TikTokAuthStoreError && error.code === "MISSING_ENCRYPTION_KEY",
  );
  assert.throws(
    () => createTikTokAuthorizationRepository({ store, encryptionKey: "not-a-key" }),
    (error) => error instanceof TikTokAuthStoreError && error.code === "INVALID_ENCRYPTION_KEY",
  );
  for (const encryptionKey of ["a".repeat(63), "g".repeat(64), "a".repeat(44), "a".repeat(42)]) {
    assert.throws(
      () => createTikTokAuthorizationRepository({ store, encryptionKey }),
      (error) => error instanceof TikTokAuthStoreError && error.code === "INVALID_ENCRYPTION_KEY",
      `rejects invalid encryption key format/length: ${encryptionKey.length}`,
    );
  }
});

test("accepts 32-byte hexadecimal and base64url encryption keys", async () => {
  for (const encryptionKey of [randomBytes(32).toString("hex"), randomBytes(32).toString("base64url")]) {
    const store = new MemoryBlobStore();
    const repository = createTikTokAuthorizationRepository({ store, encryptionKey });
    const secret = authorization(`token-${encryptionKey.length}`);
    await repository.withLock((transaction) => transaction.save(secret));
    assert.deepEqual(await repository.read(), secret);
  }
});

test("stores tokens encrypted and can read them back with an injected local store", async () => {
  const store = new MemoryBlobStore();
  const repository = createTikTokAuthorizationRepository({ store, encryptionKey: key });
  const secret = authorization("access-secret");

  await repository.withLock(async (transaction) => transaction.save(secret));

  const raw = JSON.stringify(store.inspect());
  assert.equal(raw.includes(secret.accessToken), false);
  assert.equal(raw.includes(secret.refreshToken), false);
  assert.deepEqual(await repository.read(), secret);
});

test("serializes simultaneous writers and preserves the last valid authorization on failure", async () => {
  const store = new MemoryBlobStore();
  const repository = createTikTokAuthorizationRepository({ store, encryptionKey: key });
  let active = 0;
  let maximumActive = 0;

  await Promise.all([
    repository.withLock(async (transaction) => {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      await new Promise((resolve) => setTimeout(resolve, 30));
      await transaction.save(authorization("first-access", "first-refresh"));
      active -= 1;
    }),
    repository.withLock(async (transaction) => {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      const existing = await transaction.read();
      await transaction.save(authorization("second-access", existing?.refreshToken ?? "second-refresh"));
      active -= 1;
    }),
  ]);

  assert.equal(maximumActive, 1);
  const valid = await repository.read();
  assert.ok(valid?.accessToken === "first-access" || valid?.accessToken === "second-access");

  await assert.rejects(
    repository.withLock(async (transaction) => {
      await transaction.save({ ...authorization(""), accessToken: "" });
    }),
    (error) => error instanceof TikTokAuthStoreError && error.code === "AUTHORIZATION_UPDATE_FAILED",
  );
  assert.deepEqual(await repository.read(), valid);
});

test("a writer whose lease was taken over cannot overwrite the newer authorization", async () => {
  const store = new MemoryBlobStore();
  let clock = 1_800_000_000_000;
  let notifyFirst;
  let finishFirst;
  const firstLocked = new Promise((resolve) => { notifyFirst = resolve; });
  const allowFirstToFinish = new Promise((resolve) => { finishFirst = resolve; });
  const repository = createTikTokAuthorizationRepository({
    store,
    encryptionKey: key,
    now: () => clock,
    wait: async () => undefined,
  });

  const first = repository.withLock(async (transaction) => {
    notifyFirst();
    await allowFirstToFinish;
    await assert.rejects(
      transaction.save(authorization("stale-access", "stale-refresh")),
      (error) => error instanceof TikTokAuthStoreError && error.code === "AUTHORIZATION_LOCK_LOST",
    );
  });

  await firstLocked;
  clock += 46_000;
  await repository.withLock(async (transaction) => {
    await transaction.save(authorization("new-access", "rotated-refresh"));
  });
  finishFirst();
  await first;

  assert.deepEqual(await repository.read(), authorization("new-access", "rotated-refresh"));
});

test("OAuth states are stored as hashes, expire, and can be consumed only once", async () => {
  const store = new MemoryBlobStore();
  let clock = 1_900_000_000_000;
  const repository = createTikTokAuthorizationRepository({
    store,
    encryptionKey: key,
    now: () => clock,
  });
  const stateHash = createHash("sha256").update("one-time-state").digest("hex");

  await repository.withLock((transaction) => transaction.registerOAuthState(stateHash, clock + 5_000));
  assert.equal(JSON.stringify(store.inspect()).includes("one-time-state"), false);
  assert.equal(JSON.stringify(store.inspect()).includes(stateHash), true);
  assert.equal(await repository.withLock((transaction) => transaction.consumeOAuthState(stateHash)), "production");
  assert.equal(await repository.withLock((transaction) => transaction.consumeOAuthState(stateHash)), null);

  const expiredHash = createHash("sha256").update("expired-state").digest("hex");
  await repository.withLock((transaction) => transaction.registerOAuthState(expiredHash, clock + 1_000));
  clock += 1_001;
  assert.equal(await repository.withLock((transaction) => transaction.consumeOAuthState(expiredHash)), null);
  assert.equal(JSON.stringify(store.inspect()).includes(expiredHash), false);
});

test("a slow Blob read is canceled and fails with the bounded timeout", async () => {
  const store = new FetchBackedBlobStore();
  store.delayedReads.set(1, { ms: 200 });
  const repository = createTikTokAuthorizationRepository({
    store,
    encryptionKey: key,
    operationTimeoutMs: 30,
  });

  const startedAt = Date.now();
  await assert.rejects(repository.read(), (error) =>
    error instanceof TikTokAuthStoreError && error.code === "AUTHORIZATION_STORE_TIMEOUT",
  );
  assert.ok(Date.now() - startedAt < 150);
});

test("the Blob response body remains abortable until it is fully consumed", async () => {
  const store = new FetchBackedBlobStore();
  store.slowReadBody = true;
  const repository = createTikTokAuthorizationRepository({
    store,
    encryptionKey: key,
    operationTimeoutMs: 30,
  });

  await assert.rejects(repository.read(), (error) =>
    error instanceof TikTokAuthStoreError && error.code === "AUTHORIZATION_STORE_TIMEOUT",
  );
  assert.equal(store.readBodyAborted, true);
});

test("transient Blob server errors are not retried by the SDK wrapper", async () => {
  const store = new FetchBackedBlobStore();
  store.failingFetches = 10;
  const repository = createTikTokAuthorizationRepository({ store, encryptionKey: key });

  await assert.rejects(repository.read(), (error) =>
    error instanceof TikTokAuthStoreError && error.code === "AUTHORIZATION_STORE_UNAVAILABLE",
  );
  assert.equal(store.fetchCalls, 1);
});

test("the installed Blobs SDK receives 408 instead of signed-URL 403 and fails closed without retrying", async () => {
  const observed = [];
  const fetchImplementation = async (input, init) => {
    const url = String(input);
    observed.push({ url, signal: init.signal });
    if (url.startsWith("https://blobs-api.test/")) {
      return Response.json({ url: "https://signed-blob.test/value" });
    }
    if (url === "https://signed-blob.test/value") {
      return new Response(null, { status: 403 });
    }
    throw new Error("Unexpected fake Blobs URL.");
  };
  const store = getStore({
    name: "oauth-403-test",
    siteID: "test-site",
    token: "test-token",
    apiURL: "https://blobs-api.test",
    fetch: createTikTokBlobsFetch(fetchImplementation),
  });
  const repository = createTikTokAuthorizationRepository({ store, encryptionKey: key });

  await assert.rejects(repository.read(), (error) =>
    error instanceof TikTokAuthStoreError && error.code === "AUTHORIZATION_STORE_UNAVAILABLE",
  );
  assert.deepEqual(observed.map(({ url }) => url), [
    "https://blobs-api.test/api/v1/blobs/test-site/site:oauth-403-test/authorization-v1",
    "https://signed-blob.test/value",
  ]);
  assert.ok(observed.every(({ signal }) => signal instanceof AbortSignal));
});

test("a slow conditional write is canceled and preserves the existing authorization", async () => {
  const store = new FetchBackedBlobStore();
  const repository = createTikTokAuthorizationRepository({ store, encryptionKey: key });
  const existing = authorization("existing-access", "existing-refresh");
  await repository.withLock((transaction) => transaction.save(existing));
  store.delayedWrites.set(store.writeCalls + 2, { ms: 200 });
  const timedRepository = createTikTokAuthorizationRepository({
    store,
    encryptionKey: key,
    operationTimeoutMs: 35,
  });

  await assert.rejects(timedRepository.withLock((transaction) =>
    transaction.save(authorization("replacement-access", "replacement-refresh")),
  ), (error) => error instanceof TikTokAuthStoreError && error.code === "AUTHORIZATION_STORE_TIMEOUT");
  assert.deepEqual(await repository.read(), existing);
});

test("a timed-out late write cannot overwrite a newer ETag-protected authorization", async () => {
  const store = new FetchBackedBlobStore();
  let clock = 1_900_000_000_000;
  const repository = createTikTokAuthorizationRepository({
    store, encryptionKey: key, now: () => clock,
  });
  await repository.withLock((transaction) => transaction.save(authorization("initial-access")));

  store.delayedWrites.set(store.writeCalls + 2, { ms: 180, ignoreAbort: true });
  const timedRepository = createTikTokAuthorizationRepository({
    store,
    encryptionKey: key,
    now: () => clock,
    operationTimeoutMs: 35,
  });
  await assert.rejects(timedRepository.withLock((transaction) =>
    transaction.save(authorization("late-access", "late-refresh")),
  ), (error) => error instanceof TikTokAuthStoreError && error.code === "AUTHORIZATION_STORE_TIMEOUT");

  clock += 16_000;
  await repository.withLock((transaction) =>
    transaction.save(authorization("newer-access", "newer-refresh")),
  );
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(await repository.read(), authorization("newer-access", "newer-refresh"));
});

test("lock acquisition times out within its shared operation budget", async () => {
  const store = new MemoryBlobStore();
  const keyLease = createTikTokAuthorizationRepository({ store, encryptionKey: key });
  let signalAcquired;
  let releaseLock;
  const acquired = new Promise((resolve) => { signalAcquired = resolve; });
  const waitForRelease = new Promise((resolve) => { releaseLock = resolve; });
  const holder = keyLease.withLock(async () => {
    signalAcquired();
    await waitForRelease;
  });
  await acquired;

  const bounded = createTikTokAuthorizationRepository({
    store,
    encryptionKey: key,
    operationTimeoutMs: 65,
  });
  const startedAt = Date.now();
  await assert.rejects(bounded.withLock(async () => undefined), (error) =>
    error instanceof TikTokAuthStoreError && error.code === "AUTHORIZATION_STORE_TIMEOUT",
  );
  assert.ok(Date.now() - startedAt < 200);
  releaseLock();
  await holder;
});

test("conditional ETag conflicts stop lock acquisition without stale writes", async () => {
  const store = new FetchBackedBlobStore();
  store.forcedConflicts = 50;
  const repository = createTikTokAuthorizationRepository({
    store,
    encryptionKey: key,
    operationTimeoutMs: 2_000,
  });
  await assert.rejects(repository.withLock(async () => undefined), (error) =>
    error instanceof TikTokAuthStoreError && error.code === "AUTHORIZATION_LOCK_TIMEOUT",
  );
  assert.equal(store.value, null);
});
