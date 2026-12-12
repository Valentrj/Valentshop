import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createEmptyTikTokShowcaseCollection,
  setTikTokShowcaseEditorial,
  upsertTikTokShowcaseMetadata,
} from "./tiktok-showcase.ts";
import {
  createTikTokShowcaseRepository,
  TikTokShowcaseStoreError,
  TIKTOK_SHOWCASE_STORE_NAMES,
} from "./tiktok-showcase-store.ts";

class MemoryBlobStore {
  value = null;
  sequence = 0;
  lastReadOptions = null;
  failWrites = 0;

  async getWithMetadata(_key, options) {
    this.lastReadOptions = options;
    return this.value ? { data: structuredClone(this.value.data), etag: this.value.etag } : null;
  }

  async setJSON(_key, data, conditions) {
    if (this.failWrites > 0) {
      this.failWrites -= 1;
      throw new Error("simulated write failure");
    }
    if (conditions?.onlyIfNew && this.value) return { modified: false };
    if (conditions?.onlyIfMatch && conditions.onlyIfMatch !== this.value?.etag) {
      return { modified: false };
    }
    const etag = `showcase-etag-${++this.sequence}`;
    this.value = { data: structuredClone(data), etag };
    return { modified: true, etag };
  }
}

function video(id = "7350000000000000001", overrides = {}) {
  return {
    id,
    title: "Vídeo de teste",
    create_time: 1_900_000_000,
    share_url: `https://www.tiktok.com/@valentachados/video/${id}`,
    ...overrides,
  };
}

async function saveVideo(repository, input) {
  await repository.withLock(async (transaction) => {
    const current = await transaction.read();
    await transaction.save(upsertTikTokShowcaseMetadata(current, [input]));
  });
}

test("persists validated data across repository instances and uses strong Blob reads", async () => {
  const store = new MemoryBlobStore();
  const first = createTikTokShowcaseRepository({ store, environment: "sandbox" });
  const second = createTikTokShowcaseRepository({ store, environment: "sandbox" });
  await saveVideo(first, video());

  assert.equal((await second.read()).metadataById["7350000000000000001"].title, "Vídeo de teste");
  assert.equal(store.lastReadOptions.consistency, "strong");
  assert.equal(store.value.etag, `showcase-etag-${store.sequence}`);
  assert.equal(store.value.data.metadataById["7350000000000000001"].shareUrl,
    "https://www.tiktok.com/@valentachados/video/7350000000000000001");
});

test("Sandbox drafts and published showcase use independent stores", async () => {
  assert.notEqual(TIKTOK_SHOWCASE_STORE_NAMES.sandbox, TIKTOK_SHOWCASE_STORE_NAMES.public);
  const sandboxStore = new MemoryBlobStore();
  const publicStore = new MemoryBlobStore();
  const sandbox = createTikTokShowcaseRepository({ store: sandboxStore, environment: "sandbox" });
  const published = createTikTokShowcaseRepository({ store: publicStore, environment: "public" });

  await saveVideo(sandbox, video());
  assert.equal(Object.keys((await published.read()).metadataById).length, 0);

  const publishedCandidate = upsertTikTokShowcaseMetadata(createEmptyTikTokShowcaseCollection(), [video()]);
  await assert.rejects(
    published.withLock((transaction) => transaction.save(publishedCandidate)),
    (error) => error instanceof Error && error.code === "UNSELECTED_PUBLIC_VIDEO",
  );
  const selected = setTikTokShowcaseEditorial(publishedCandidate, "7350000000000000001", { sortOrder: 0 });
  await published.withLock((transaction) => transaction.save(selected));
  assert.equal(Object.keys((await published.read()).metadataById).length, 1);
  assert.equal(Object.keys((await sandbox.read()).editorialById).length, 0);
});

test("ETag locks serialize concurrent updates without losing writes", async () => {
  const store = new MemoryBlobStore();
  const repositories = Array.from({ length: 4 }, () =>
    createTikTokShowcaseRepository({ store, environment: "sandbox" }));

  await Promise.all(repositories.map((repository, index) => repository.withLock(async (transaction) => {
    const current = await transaction.read();
    await new Promise((resolve) => setTimeout(resolve, index % 2));
    await transaction.save(upsertTikTokShowcaseMetadata(current, [video(`${7350000000000000001n + BigInt(index)}`)]));
  })));

  const result = await repositories[0].read();
  assert.equal(Object.keys(result.metadataById).length, 4);
  assert.equal(store.value.data.lease, null);
});

test("fails closed on corrupt stored data and conditional-write failures", async () => {
  const corruptStore = new MemoryBlobStore();
  corruptStore.value = { data: { version: 99 }, etag: "corrupt" };
  const corruptRepository = createTikTokShowcaseRepository({ store: corruptStore, environment: "sandbox" });
  await assert.rejects(corruptRepository.read(), (error) =>
    error instanceof TikTokShowcaseStoreError && error.code === "SHOWCASE_STORE_CORRUPT");

  const failingStore = new MemoryBlobStore();
  failingStore.failWrites = 1;
  const failingRepository = createTikTokShowcaseRepository({ store: failingStore, environment: "sandbox" });
  await assert.rejects(failingRepository.withLock(async (transaction) => {
    await transaction.save(upsertTikTokShowcaseMetadata(createEmptyTikTokShowcaseCollection(), [video()]));
  }), (error) => error instanceof TikTokShowcaseStoreError && error.code === "SHOWCASE_STORE_UNAVAILABLE");
  assert.equal(await failingRepository.read().then((value) => Object.keys(value.metadataById).length), 0);
});
