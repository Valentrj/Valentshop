import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createEmptyTikTokShowcaseCollection,
  setTikTokShowcaseEditorial,
  upsertTikTokShowcaseMetadata,
} from "./tiktok-showcase.ts";
import { createTikTokShowcaseRepository } from "./tiktok-showcase-store.ts";
import {
  getSelectedTikTokShowcaseIds,
  publishTikTokShowcaseSelection,
  getTikTokShowcaseSelectionFingerprint,
  mergeVerifiedTikTokShowcaseVideos,
  removePublishedTikTokShowcaseVideo,
  toPublicTikTokShowcaseVideos,
} from "./tiktok-showcase-publication.ts";
import { queryTikTokSandboxVideosByIds } from "./tiktok-sandbox-videos.ts";

function video(id, overrides = {}) {
  return {
    id,
    title: `Vídeo ${id}`,
    share_url: `https://www.tiktok.com/@valentachados/video/${id}`,
    create_time: 1_900_000_000,
    ...overrides,
  };
}

function select(collection, value, sortOrder) {
  return setTikTokShowcaseEditorial(upsertTikTokShowcaseMetadata(collection, [value]), value.id, { sortOrder });
}

function memoryRepository(initial = createEmptyTikTokShowcaseCollection()) {
  let state = structuredClone(initial);
  let lockCalls = 0;
  let saveCalls = 0;
  return {
    get state() { return state; },
    set state(value) { state = structuredClone(value); },
    get lockCalls() { return lockCalls; },
    get saveCalls() { return saveCalls; },
    async read() { return structuredClone(state); },
    async withLock(operation) {
      lockCalls += 1;
      return operation({
        async read() { return structuredClone(state); },
        async save(value) { saveCalls += 1; state = structuredClone(value); },
      });
    },
  };
}

test("fingerprint covers persisted selected IDs and their editorial order", () => {
  const first = select(select(createEmptyTikTokShowcaseCollection(), video("7350000000000000001"), 0), video("7350000000000000002"), 1);
  const reordered = select(select(createEmptyTikTokShowcaseCollection(), video("7350000000000000002"), 0), video("7350000000000000001"), 1);
  assert.deepEqual(getSelectedTikTokShowcaseIds(first), ["7350000000000000001", "7350000000000000002"]);
  assert.notEqual(getTikTokShowcaseSelectionFingerprint(first), getTikTokShowcaseSelectionFingerprint(reordered));
});

test("publication is all-or-nothing and rejects a selection changed during TikTok verification", async () => {
  const selected = video("7350000000000000001");
  const sandbox = memoryRepository(select(createEmptyTikTokShowcaseCollection(), selected, 0));
  const published = memoryRepository();
  const fingerprint = getTikTokShowcaseSelectionFingerprint(sandbox.state);

  await assert.rejects(publishTikTokShowcaseSelection({
    sandboxRepository: sandbox,
    publicRepository: published,
    expectedFingerprint: fingerprint,
    queryVideos: async () => { throw new Error("TikTok unavailable"); },
  }));
  assert.equal(published.lockCalls, 0);
  assert.equal(published.saveCalls, 0);

  await assert.rejects(publishTikTokShowcaseSelection({
    sandboxRepository: sandbox,
    publicRepository: published,
    expectedFingerprint: fingerprint,
    queryVideos: async () => {
      sandbox.state = select(sandbox.state, video("7350000000000000002"), 1);
      return [selected];
    },
  }), (error) => error.code === "SELECTION_CHANGED");
  assert.equal(published.lockCalls, 0);
  assert.equal(published.saveCalls, 0);
});

test("publication commits the complete verified set once after successful validation", async () => {
  const selected = video("7350000000000000001");
  const sandbox = memoryRepository(select(createEmptyTikTokShowcaseCollection(), selected, 0));
  const published = memoryRepository();
  const fingerprint = getTikTokShowcaseSelectionFingerprint(sandbox.state);
  const result = await publishTikTokShowcaseSelection({
    sandboxRepository: sandbox,
    publicRepository: published,
    expectedFingerprint: fingerprint,
    queryVideos: async (ids) => {
      assert.deepEqual(ids, [selected.id]);
      return [selected];
    },
  });
  assert.equal(result.count, 1);
  assert.equal(published.saveCalls, 1);
  assert.deepEqual(toPublicTikTokShowcaseVideos(published.state).map(({ id }) => id), [selected.id]);
});

test("publication rejects verified metadata without required share_url before any public write", async () => {
  const selected = video("7350000000000000001");
  const sandbox = memoryRepository(select(createEmptyTikTokShowcaseCollection(), selected, 0));
  const published = memoryRepository();
  await assert.rejects(publishTikTokShowcaseSelection({
    sandboxRepository: sandbox,
    publicRepository: published,
    expectedFingerprint: getTikTokShowcaseSelectionFingerprint(sandbox.state),
    queryVideos: async () => [{ id: selected.id, title: "Verified title" }],
  }), (error) => error.code === "VERIFIED_SET_INVALID");

  assert.equal(published.lockCalls, 1);
  assert.equal(published.saveCalls, 0);
});

test("publishes only verified selected IDs, deduplicates and preserves Sandbox editorial order", () => {
  const first = video("7350000000000000001");
  const second = video("7350000000000000002");
  const sandbox = select(select(createEmptyTikTokShowcaseCollection(), second, 9), first, 2);
  const result = mergeVerifiedTikTokShowcaseVideos(createEmptyTikTokShowcaseCollection(), sandbox, [second, first]);
  assert.deepEqual(Object.keys(result.metadataById).sort(), ["7350000000000000001", "7350000000000000002"]);
  assert.deepEqual(toPublicTikTokShowcaseVideos(result).map(({ id }) => id), [first.id, second.id]);
  assert.equal(result.editorialById[first.id].sortOrder, 0);
  assert.equal(result.editorialById[second.id].sortOrder, 1);
  assert.throws(() => mergeVerifiedTikTokShowcaseVideos(createEmptyTikTokShowcaseCollection(), sandbox, [first]));
  assert.throws(() => mergeVerifiedTikTokShowcaseVideos(createEmptyTikTokShowcaseCollection(), sandbox, [first, first]));
});

test("republication refreshes metadata while retaining public order/product curation and appending new videos", () => {
  const existing = video("7350000000000000001", { title: "old metadata" });
  const otherPublic = video("7350000000000000003");
  const newSelected = video("7350000000000000002", { title: "fresh from TikTok" });

  let published = select(createEmptyTikTokShowcaseCollection(), existing, 0);
  published = setTikTokShowcaseEditorial(published, existing.id, { sortOrder: 4, productId: "public-product" });
  published = select(published, otherPublic, 1);
  published = setTikTokShowcaseEditorial(published, otherPublic.id, { sortOrder: 8, productId: "other-product" });
  const existingEditorial = structuredClone(published.editorialById[existing.id]);
  const otherEditorial = structuredClone(published.editorialById[otherPublic.id]);

  let sandbox = select(createEmptyTikTokShowcaseCollection(), newSelected, 0);
  sandbox = select(sandbox, video(existing.id, { title: "sandbox copy" }), 1);
  sandbox = setTikTokShowcaseEditorial(sandbox, newSelected.id, { sortOrder: 0, productId: "sandbox-new-product" });
  const verifiedExisting = video(existing.id, { title: "refreshed from TikTok" });
  published = mergeVerifiedTikTokShowcaseVideos(published, sandbox, [newSelected, verifiedExisting]);

  assert.equal(Object.keys(published.metadataById).length, 3);
  assert.equal(published.metadataById[existing.id].title, "refreshed from TikTok");
  assert.deepEqual(published.editorialById[existing.id], existingEditorial);
  assert.deepEqual(published.editorialById[otherPublic.id], otherEditorial);
  assert.deepEqual(published.editorialById[newSelected.id], { sortOrder: 9, productId: "sandbox-new-product" });
  assert.deepEqual(toPublicTikTokShowcaseVideos(published).map(({ id }) => id), [existing.id, otherPublic.id, newSelected.id]);
});

test("two concurrent complete publications serialize without duplicates or editorial loss", async () => {
  class MemoryBlobStore {
    value = null;
    sequence = 0;

    async getWithMetadata() {
      return this.value ? { data: structuredClone(this.value.data), etag: this.value.etag } : null;
    }

    async setJSON(_key, data, conditions) {
      if (conditions?.onlyIfNew && this.value) return { modified: false };
      if (conditions?.onlyIfMatch && conditions.onlyIfMatch !== this.value?.etag) return { modified: false };
      const etag = `showcase-etag-${++this.sequence}`;
      this.value = { data: structuredClone(data), etag };
      return { modified: true, etag };
    }
  }

  const sandboxBlob = new MemoryBlobStore();
  const publicBlob = new MemoryBlobStore();
  const sandboxRepository = createTikTokShowcaseRepository({ store: sandboxBlob, environment: "sandbox" });
  const publicRepository = createTikTokShowcaseRepository({ store: publicBlob, environment: "public" });
  const item = video("7350000000000000001");
  const sandboxSelection = setTikTokShowcaseEditorial(
    upsertTikTokShowcaseMetadata(createEmptyTikTokShowcaseCollection(), [item]),
    item.id,
    { sortOrder: 7, productId: "selected-product" },
  );
  await sandboxRepository.withLock((transaction) => transaction.save(sandboxSelection));
  const fingerprint = getTikTokShowcaseSelectionFingerprint(sandboxSelection);
  let queryCalls = 0;

  const publications = await Promise.all([0, 1].map(() => publishTikTokShowcaseSelection({
    sandboxRepository: createTikTokShowcaseRepository({ store: sandboxBlob, environment: "sandbox" }),
    publicRepository: createTikTokShowcaseRepository({ store: publicBlob, environment: "public" }),
    expectedFingerprint: fingerprint,
    queryVideos: async (ids) => {
      queryCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
      assert.deepEqual(ids, [item.id]);
      return [item];
    },
  })));

  const finalPublic = await publicRepository.read();
  assert.equal(queryCalls, 2);
  assert.deepEqual(publications.map(({ count }) => count), [1, 1]);
  assert.deepEqual(Object.keys(finalPublic.metadataById), [item.id]);
  assert.deepEqual(finalPublic.editorialById[item.id], { sortOrder: 0, productId: "selected-product" });
});

test("public removal only removes the public copy and API projection excludes editorial and unknown fields", () => {
  const item = video("7350000000000000001");
  const sandbox = select(createEmptyTikTokShowcaseCollection(), item, 0);
  const published = mergeVerifiedTikTokShowcaseVideos(createEmptyTikTokShowcaseCollection(), sandbox, [item]);
  const removed = removePublishedTikTokShowcaseVideo(published, item.id);
  assert.equal(Object.keys(removed.metadataById).length, 0);
  assert.equal(sandbox.editorialById[item.id].sortOrder, 0);
  assert.deepEqual(Object.keys(toPublicTikTokShowcaseVideos(published)[0]).sort(), ["createTime", "id", "shareUrl", "title"].sort());
  assert.equal(JSON.stringify(toPublicTikTokShowcaseVideos(published)).includes("token"), false);
});

test("video/query revalidates batches of no more than 20 against the Sandbox authorization", async () => {
  const ids = Array.from({ length: 21 }, (_, index) => `${7350000000000000001n + BigInt(index)}`);
  const batchSizes = [];
  const requests = [];
  const repository = {
    withLock: (operation) => operation({
      read: async () => ({
        accessToken: "sandbox-only-token",
        refreshToken: "sandbox-refresh-token",
        accessTokenExpiresAt: 1_900_000_000,
        refreshTokenExpiresAt: 2_000_000_000,
        openId: "sandbox-user",
        scopes: ["video.list"],
      }),
      save: async () => assert.fail("unexpected token refresh"),
    }),
  };
  const result = await queryTikTokSandboxVideosByIds({
    repository,
    config: { clientKey: "key", clientSecret: "secret" },
    videoIds: ids,
    now: () => 1_800_000_000_000,
    fetchImplementation: async (url, init) => {
      requests.push({ url: new URL(url), init });
      const batch = JSON.parse(init.body).filters.video_ids;
      batchSizes.push(batch.length);
      return Response.json({
        data: { videos: batch.map((id) => ({ id, share_url: `https://www.tiktok.com/@user/video/${id}` })) },
        error: { code: "ok" },
      });
    },
  });
  assert.deepEqual(batchSizes, [20, 1]);
  assert.equal(result.length, 21);
  for (const { url, init } of requests) {
    assert.equal(url.href.startsWith("https://open.tiktokapis.com/v2/video/query/?fields="), true);
    assert.equal(url.searchParams.get("fields"), "id,title,video_description,create_time,cover_image_url,share_url,embed_link,duration");
    assert.equal(init.headers.Authorization, "Bearer sandbox-only-token");
    assert.equal(init.redirect, "error");
  }
  await assert.rejects(queryTikTokSandboxVideosByIds({
    repository,
    config: { clientKey: "key", clientSecret: "secret" },
    videoIds: ids.slice(0, 1),
    now: () => 1_800_000_000_000,
    fetchImplementation: async () => Response.json({
      data: { videos: [] }, error: { code: "ok" },
    }),
  }), (error) => error.code === "INVALID_TIKTOK_RESPONSE");
});
