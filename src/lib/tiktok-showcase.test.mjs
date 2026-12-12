import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createEmptyTikTokShowcaseCollection,
  normalizeTikTokShowcaseCollection,
  normalizeTikTokVideoMetadata,
  setTikTokShowcaseEditorial,
  TikTokShowcaseDataError,
  upsertTikTokShowcaseMetadata,
} from "./tiktok-showcase.ts";

function video(overrides = {}) {
  return {
    id: "7350000000000000001",
    title: "  Luminária\nLED  ",
    video_description: "Demonstração\u0000 real",
    create_time: 1_900_000_000,
    cover_image_url: "https://p16-sign-sg.tiktokcdn.com/cover.jpg?token=short-lived",
    share_url: "https://www.tiktok.com/@valentachados/video/7350000000000000001",
    embed_link: "https://www.tiktok.com/player/v1/7350000000000000001",
    duration: 31,
    ...overrides,
  };
}

test("normalizes API metadata into a validated, minimal canonical model", () => {
  assert.deepEqual(normalizeTikTokVideoMetadata(video()), {
    id: "7350000000000000001",
    title: "Luminária LED",
    description: "Demonstração real",
    createTime: 1_900_000_000,
    coverImageUrl: "https://p16-sign-sg.tiktokcdn.com/cover.jpg?token=short-lived",
    shareUrl: "https://www.tiktok.com/@valentachados/video/7350000000000000001",
    embedLink: "https://www.tiktok.com/player/v1/7350000000000000001",
    duration: 31,
  });
});

test("rejects invalid IDs, untrusted URLs, oversized text, and malformed numeric fields", () => {
  const invalidVideos = [
    video({ id: "../secret" }),
    video({ share_url: "javascript:alert(1)" }),
    video({ share_url: "https://tiktok.com.attacker.example/video/1" }),
    video({ share_url: "https://user:pass@tiktok.com/video/1" }),
    video({ cover_image_url: "https://not-tiktok.example/cover.jpg" }),
    video({ title: "x".repeat(151) }),
    video({ create_time: -1 }),
    video({ duration: 1.5 }),
  ];
  for (const value of invalidVideos) {
    assert.throws(() => normalizeTikTokVideoMetadata(value), (error) =>
      error instanceof TikTokShowcaseDataError && error.code === "INVALID_VIDEO_METADATA");
  }
});

test("preserves API video descriptions up to the Sandbox preview limit", () => {
  const longDescription = "x".repeat(4_000);
  assert.equal(normalizeTikTokVideoMetadata(video({ video_description: longDescription })).description, longDescription);
  assert.throws(() => normalizeTikTokVideoMetadata(video({ video_description: `${longDescription}x` })), (error) =>
    error instanceof TikTokShowcaseDataError && error.code === "INVALID_VIDEO_METADATA");
});

test("accepts a Sandbox draft without optional share_url but still requires it for public data", () => {
  const apiVideo = video({ share_url: undefined });
  const metadata = normalizeTikTokVideoMetadata(apiVideo);
  assert.equal(metadata.id, apiVideo.id);
  assert.equal("shareUrl" in metadata, false);

  const draft = setTikTokShowcaseEditorial(
    upsertTikTokShowcaseMetadata(createEmptyTikTokShowcaseCollection(), [metadata]),
    metadata.id,
    { sortOrder: 0 },
  );
  assert.deepEqual(normalizeTikTokShowcaseCollection(draft, "sandbox"), draft);
  assert.throws(() => normalizeTikTokShowcaseCollection(draft, "public"), (error) =>
    error instanceof TikTokShowcaseDataError && error.code === "INVALID_VIDEO_METADATA");
});

test("deduplicates repeated TikTok IDs and metadata refresh preserves editorial decisions", () => {
  let collection = upsertTikTokShowcaseMetadata(createEmptyTikTokShowcaseCollection(), [video()]);
  collection = setTikTokShowcaseEditorial(collection, "7350000000000000001", {
    sortOrder: 4,
    productId: "luminaria-globo-led-galaxia",
  });
  collection = upsertTikTokShowcaseMetadata(collection, [
    video({ title: "Título antigo" }),
    video({ title: "Título atualizado", duration: 35 }),
  ]);

  assert.deepEqual(Object.keys(collection.metadataById), ["7350000000000000001"]);
  assert.equal(collection.metadataById["7350000000000000001"].title, "Título atualizado");
  assert.equal(collection.metadataById["7350000000000000001"].duration, 35);
  assert.deepEqual(collection.editorialById["7350000000000000001"], {
    sortOrder: 4,
    productId: "luminaria-globo-led-galaxia",
  });
});

test("selection is editorial and public collections reject unselected metadata", () => {
  const collection = upsertTikTokShowcaseMetadata(createEmptyTikTokShowcaseCollection(), [video()]);
  assert.throws(() => normalizeTikTokShowcaseCollection(collection, "public"), (error) =>
    error instanceof TikTokShowcaseDataError && error.code === "UNSELECTED_PUBLIC_VIDEO");

  const selected = setTikTokShowcaseEditorial(collection, "7350000000000000001", { sortOrder: 0 });
  assert.deepEqual(normalizeTikTokShowcaseCollection(selected, "public"), selected);
  assert.throws(() => setTikTokShowcaseEditorial(collection, "7350000000000000001", {
    sortOrder: -1,
  }), (error) => error instanceof TikTokShowcaseDataError && error.code === "INVALID_EDITORIAL_DATA");
});

test("removing selection deletes only editorial data and retains video metadata", () => {
  const selected = setTikTokShowcaseEditorial(
    upsertTikTokShowcaseMetadata(createEmptyTikTokShowcaseCollection(), [video()]),
    "7350000000000000001",
    { sortOrder: 2, productId: "luminaria-globo-led-galaxia" },
  );
  const deselected = setTikTokShowcaseEditorial(selected, "7350000000000000001", null);

  assert.deepEqual(deselected.metadataById, selected.metadataById);
  assert.equal(deselected.editorialById["7350000000000000001"], undefined);
});
