import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import {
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
