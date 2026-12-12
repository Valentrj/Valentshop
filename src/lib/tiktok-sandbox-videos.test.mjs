import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { createTikTokAuthorizationRepository } from "./tiktok-auth-store.ts";
import {
  createEmptyTikTokShowcaseCollection,
  normalizeTikTokVideoMetadata,
  setTikTokShowcaseEditorial,
  upsertTikTokShowcaseMetadata,
} from "./tiktok-showcase.ts";
import {
  listTikTokSandboxVideos,
  TIKTOK_ACCESS_TOKEN_REFRESH_MARGIN_SECONDS,
  TIKTOK_VIDEO_LIST_ENDPOINT,
  TIKTOK_VIDEO_LIST_FIELDS,
  TIKTOK_VIDEO_PAGE_SIZE,
  TIKTOK_VIDEO_PREVIEW_MAX_PAGES,
  TikTokSandboxVideosError,
} from "./tiktok-sandbox-videos.ts";

class MemoryBlobStore {
  value = null;
  sequence = 0;
  failWritesRemaining = 0;

  async getWithMetadata() {
    return this.value ? { data: structuredClone(this.value.data), etag: this.value.etag } : null;
  }

  async setJSON(_key, data, conditions) {
    if (this.failWritesRemaining > 0) {
      this.failWritesRemaining -= 1;
      throw new Error("test write failure");
    }
    if (conditions?.onlyIfNew && this.value) return { modified: false };
    if (conditions?.onlyIfMatch && conditions.onlyIfMatch !== this.value?.etag) return { modified: false };
    const etag = `sandbox-videos-etag-${++this.sequence}`;
    this.value = { data: structuredClone(data), etag };
    return { modified: true, etag };
  }
}

const now = 1_900_000_000_000;
const nowSeconds = Math.floor(now / 1_000);
const config = {
  clientKey: "sandbox-client-key",
  clientSecret: "sandbox-client-secret-test-value",
  redirectUri: "https://valentshop.netlify.app/api/tiktok/oauth/callback",
};
const cursorSigningKey = randomBytes(32);
const fields = TIKTOK_VIDEO_LIST_FIELDS.join(",");

function createRepository(key = randomBytes(32).toString("base64url")) {
  const store = new MemoryBlobStore();
  const repository = createTikTokAuthorizationRepository({ store, encryptionKey: key, now: () => now });
  return { repository, store };
}

function authorization(overrides = {}) {
  return {
    accessToken: "sandbox-access-old",
    refreshToken: "sandbox-refresh-old",
    accessTokenExpiresAt: nowSeconds + 3_600,
    refreshTokenExpiresAt: nowSeconds + 30 * 24 * 60 * 60,
    openId: "sandbox-open-id",
    scopes: ["user.info.basic", "video.list"],
    ...overrides,
  };
}

async function saveAuthorization(repository, value = authorization()) {
  await repository.withLock((transaction) => transaction.save(value));
}

function videoListResponse({ cursor = 0, hasMore = false, videos = [] } = {}) {
  return Response.json({
    data: { videos, cursor, has_more: hasMore },
    error: { code: "ok", message: "", log_id: "test-log-id" },
  });
}

function validVideo(id = "sandbox-video-1") {
  return {
    id,
    title: "Sandbox preview video",
    video_description: "Public video description",
    create_time: nowSeconds - 100,
    cover_image_url: "https://p16-sign-sg.tiktokcdn.com/cover.jpg",
    share_url: "https://www.tiktok.com/@account/video/123",
    embed_link: "https://www.tiktok.com/player/v1/123",
    duration: 18,
    unexpected: "must not be returned",
  };
}

function assertErrorCode(code) {
  return (error) => error instanceof TikTokSandboxVideosError && error.code === code;
}

test("uses only the Sandbox authorization and requests the exact video fields", async () => {
  const production = createRepository(randomBytes(32).toString("hex"));
  const sandbox = createRepository(randomBytes(32).toString("base64url"));
  const productionAuthorization = authorization({
    accessToken: "production-secret-token",
    refreshToken: "production-secret-refresh",
    openId: "production-open-id",
  });
  await saveAuthorization(production.repository, productionAuthorization);
  await saveAuthorization(sandbox.repository, authorization());

  let requestUrl;
  let requestOptions;
  const page = await listTikTokSandboxVideos({
    repository: sandbox.repository,
    config,
    cursorSigningKey,
    now: () => now,
    fetchImplementation: async (url, options) => {
      requestUrl = new URL(url);
      requestOptions = options;
      return videoListResponse({ videos: [validVideo()] });
    },
  });

  assert.equal(page.environment, "sandbox");
  assert.deepEqual(page.videos, [{
    id: "sandbox-video-1",
    title: "Sandbox preview video",
    video_description: "Public video description",
    create_time: nowSeconds - 100,
    cover_image_url: "https://p16-sign-sg.tiktokcdn.com/cover.jpg",
    share_url: "https://www.tiktok.com/@account/video/123",
    embed_link: "https://www.tiktok.com/player/v1/123",
    duration: 18,
  }]);
  assert.equal(JSON.stringify(page).includes("sandbox-access-old"), false);
  assert.equal(JSON.stringify(page).includes("sandbox-refresh-old"), false);
  assert.equal(JSON.stringify(page).includes(config.clientSecret), false);
  assert.equal(requestUrl.origin + requestUrl.pathname, TIKTOK_VIDEO_LIST_ENDPOINT);
  assert.equal(requestUrl.searchParams.get("fields"), fields);
  assert.deepEqual(JSON.parse(requestOptions.body), { max_count: 20 });
  assert.equal(requestOptions.headers.Authorization, "Bearer sandbox-access-old");
  assert.equal(JSON.stringify(page).includes("production-secret-token"), false);
  assert.deepEqual(await production.repository.read(), productionAuthorization);
  assert.equal(JSON.stringify(sandbox.store.value).includes("sandbox-access-old"), false);
  assert.equal(JSON.stringify(sandbox.store.value).includes("sandbox-refresh-old"), false);
  assert.equal(TIKTOK_VIDEO_PAGE_SIZE, 20);
});

test("accepts the official tiktokcdn-us.com host but rejects subdomains and lookalikes", async () => {
  const { repository } = createRepository();
  await saveAuthorization(repository);
  const hosts = [
    "https://tiktokcdn-us.com/cover.jpg",
    "https://sub.tiktokcdn-us.com/cover.jpg",
    "https://tiktokcdn-us.com.evil.example/cover.jpg",
    "https://tiktokcdn-us.co/cover.jpg",
  ];
  const page = await listTikTokSandboxVideos({
    repository, config, cursorSigningKey, now: () => now,
    fetchImplementation: async () => videoListResponse({
      videos: hosts.map((cover_image_url, index) => ({ ...validVideo(`video-${index}`), cover_image_url })),
    }),
  });

  assert.equal(page.videos[0].cover_image_url, hosts[0]);
  for (const video of page.videos.slice(1)) assert.equal(video.cover_image_url, undefined);
});

test("selects a representative TikTok API video when optional share_url and embed_link are omitted", async () => {
  const { repository } = createRepository();
  await saveAuthorization(repository);
  const apiVideo = {
    id: "7350000000000000001",
    title: "Creator title",
    video_description: "Creator description",
    create_time: nowSeconds - 100,
    cover_image_url: "https://p16-sign-sg.tiktokcdn.com/cover.jpg",
    duration: 18,
  };
  const page = await listTikTokSandboxVideos({
    repository, config, cursorSigningKey, now: () => now,
    fetchImplementation: async () => videoListResponse({ videos: [apiVideo] }),
  });

  assert.deepEqual(page.videos, [apiVideo]);
  assert.equal(page.videos[0].share_url, undefined);
  assert.equal(page.videos[0].embed_link, undefined);

  const metadata = normalizeTikTokVideoMetadata(page.videos[0]);
  const selected = setTikTokShowcaseEditorial(
    upsertTikTokShowcaseMetadata(createEmptyTikTokShowcaseCollection(), [metadata]),
    metadata.id,
    { sortOrder: 0 },
  );
  assert.equal(selected.editorialById[apiVideo.id].sortOrder, 0);
  assert.equal(selected.metadataById[apiVideo.id].shareUrl, undefined);
});

test("requires an existing Sandbox authorization", async () => {
  const { repository } = createRepository();
  await assert.rejects(
    listTikTokSandboxVideos({
      repository, config, cursorSigningKey, now: () => now,
      fetchImplementation: async () => { throw new Error("must not call TikTok"); },
    }),
    assertErrorCode("SANDBOX_NOT_CONNECTED"),
  );
});

test("requires the video.list permission before making TikTok API calls", async () => {
  const { repository } = createRepository();
  await saveAuthorization(repository, authorization({ scopes: ["user.info.basic"] }));
  await assert.rejects(
    listTikTokSandboxVideos({
      repository, config, cursorSigningKey, now: () => now,
      fetchImplementation: async () => { throw new Error("must not call TikTok"); },
    }),
    assertErrorCode("VIDEO_LIST_SCOPE_MISSING"),
  );
});

test("renews an expiring token under the Sandbox lock and persists the rotated refresh token", async () => {
  const { repository } = createRepository();
  const old = authorization({
    accessTokenExpiresAt: nowSeconds + TIKTOK_ACCESS_TOKEN_REFRESH_MARGIN_SECONDS,
  });
  await saveAuthorization(repository, old);
  const calls = [];
  const page = await listTikTokSandboxVideos({
    repository, config, cursorSigningKey, now: () => now,
    fetchImplementation: async (url, options) => {
      calls.push({ url: String(url), options });
      if (String(url) === "https://open.tiktokapis.com/v2/oauth/token/") {
        const body = new URLSearchParams(options.body);
        assert.equal(body.get("grant_type"), "refresh_token");
        assert.equal(body.get("client_key"), config.clientKey);
        assert.equal(body.get("client_secret"), config.clientSecret);
        assert.equal(body.get("refresh_token"), old.refreshToken);
        return Response.json({
          access_token: "sandbox-access-rotated",
          refresh_token: "sandbox-refresh-rotated",
          expires_in: 7_200,
          refresh_expires_in: 15_552_000,
          open_id: old.openId,
          scope: old.scopes.join(","),
          token_type: "Bearer",
        });
      }
      assert.equal(options.headers.Authorization, "Bearer sandbox-access-rotated");
      return videoListResponse({ videos: [validVideo()] });
    },
  });

  assert.equal(calls.length, 2);
  assert.equal(page.videos.length, 1);
  assert.deepEqual(await repository.read(), {
    accessToken: "sandbox-access-rotated",
    refreshToken: "sandbox-refresh-rotated",
    accessTokenExpiresAt: nowSeconds + 7_200,
    refreshTokenExpiresAt: nowSeconds + 15_552_000,
    openId: old.openId,
    scopes: old.scopes,
  });
});

test("concurrent Sandbox requests share one refresh-token rotation", async () => {
  const { repository } = createRepository();
  const old = authorization({
    accessTokenExpiresAt: nowSeconds + TIKTOK_ACCESS_TOKEN_REFRESH_MARGIN_SECONDS,
  });
  await saveAuthorization(repository, old);
  let refreshCalls = 0;
  const fetchImplementation = async (url, options) => {
    if (String(url) === "https://open.tiktokapis.com/v2/oauth/token/") {
      refreshCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 25));
      return Response.json({
        access_token: "sandbox-access-rotated-concurrently",
        refresh_token: "sandbox-refresh-rotated-concurrently",
        expires_in: 7_200,
        refresh_expires_in: 15_552_000,
        open_id: old.openId,
        scope: old.scopes.join(","),
        token_type: "Bearer",
      });
    }
    assert.equal(options.headers.Authorization, "Bearer sandbox-access-rotated-concurrently");
    return videoListResponse({ videos: [validVideo()] });
  };
  const [first, second] = await Promise.all([1, 2].map(() => listTikTokSandboxVideos({
    repository, config, cursorSigningKey, now: () => now, fetchImplementation,
  })));

  assert.equal(refreshCalls, 1);
  assert.equal(first.videos.length, 1);
  assert.equal(second.videos.length, 1);
  assert.equal((await repository.read()).refreshToken, "sandbox-refresh-rotated-concurrently");
});

test("failed renewal preserves the complete stored authorization and never calls video/list", async () => {
  for (const refreshResponse of [
    new Response("private TikTok error detail", { status: 500 }),
    Response.json({ access_token: "partial", refresh_token: "", error_description: "do not expose" }),
  ]) {
    const { repository } = createRepository();
    const old = authorization({ accessTokenExpiresAt: nowSeconds + 1 });
    await saveAuthorization(repository, old);
    let calls = 0;
    await assert.rejects(
      listTikTokSandboxVideos({
        repository, config, cursorSigningKey, now: () => now,
        fetchImplementation: async () => { calls += 1; return refreshResponse; },
      }),
      assertErrorCode("TOKEN_REFRESH_FAILED"),
    );
    assert.equal(calls, 1);
    assert.deepEqual(await repository.read(), old);
  }
});

test("preserves stored authorization if persistence fails after a rotated token response", async () => {
  const { repository, store } = createRepository();
  const old = authorization({ accessTokenExpiresAt: nowSeconds + 1 });
  await saveAuthorization(repository, old);
  let calls = 0;
  await assert.rejects(
    listTikTokSandboxVideos({
      repository, config, cursorSigningKey, now: () => now,
      fetchImplementation: async (url) => {
        calls += 1;
        if (String(url) !== "https://open.tiktokapis.com/v2/oauth/token/") return videoListResponse();
        store.failWritesRemaining = 2;
        return Response.json({
          access_token: "rotated-but-not-persisted",
          refresh_token: "rotated-refresh-not-persisted",
          expires_in: 7_200,
          refresh_expires_in: 15_552_000,
          open_id: old.openId,
          scope: old.scopes.join(","),
          token_type: "Bearer",
        });
      },
    }),
    assertErrorCode("AUTHORIZATION_STORE_FAILED"),
  );
  assert.equal(calls, 1);
  assert.deepEqual(await repository.read(), old);
});

test("reports expired refresh authorization without replacing it", async () => {
  const { repository } = createRepository();
  const old = authorization({
    accessTokenExpiresAt: nowSeconds - 1,
    refreshTokenExpiresAt: nowSeconds - 1,
  });
  await saveAuthorization(repository, old);
  await assert.rejects(
    listTikTokSandboxVideos({ repository, config, cursorSigningKey, now: () => now }),
    assertErrorCode("REFRESH_TOKEN_EXPIRED"),
  );
  assert.deepEqual(await repository.read(), old);
});

test("handles TikTok HTTP, API, and malformed response errors without exposing bodies", async () => {
  const cases = [
    { response: new Response("private HTTP details", { status: 429 }), code: "VIDEO_LIST_FAILED" },
    { response: Response.json({ error: { code: "scope_not_authorized", message: "private" } }), code: "VIDEO_LIST_FAILED" },
    { response: Response.json({ data: { videos: "bad", cursor: 0, has_more: false } }), code: "INVALID_TIKTOK_RESPONSE" },
  ];
  for (const scenario of cases) {
    const { repository } = createRepository();
    await saveAuthorization(repository);
    await assert.rejects(
      listTikTokSandboxVideos({
        repository, config, cursorSigningKey, now: () => now,
        fetchImplementation: async () => scenario.response,
      }),
      (error) => error instanceof TikTokSandboxVideosError && error.code === scenario.code &&
        !error.message.includes("private"),
    );
  }
});

test("validates signed cursors, expires them, and caps pagination at ten pages", async () => {
  const { repository } = createRepository();
  await saveAuthorization(repository);
  let calls = 0;
  let cursorToken;
  for (let expectedPage = 1; expectedPage <= TIKTOK_VIDEO_PREVIEW_MAX_PAGES; expectedPage += 1) {
    const page = await listTikTokSandboxVideos({
      repository, config, cursorSigningKey, cursorToken, now: () => now,
      fetchImplementation: async (url, options) => {
        calls += 1;
        const requestUrl = new URL(url);
        assert.equal(requestUrl.searchParams.get("fields"), fields);
        const request = JSON.parse(options.body);
        assert.equal(request.max_count, 20);
        if (expectedPage === 1) assert.equal("cursor" in request, false);
        else assert.equal(request.cursor, now - (expectedPage - 1) * 1_000);
        return videoListResponse({
          cursor: now - expectedPage * 1_000,
          hasMore: true,
          videos: [validVideo(`sandbox-video-${expectedPage}`)],
        });
      },
    });
    assert.equal(page.page, expectedPage);
    if (expectedPage < TIKTOK_VIDEO_PREVIEW_MAX_PAGES) {
      assert.equal(page.hasMore, true);
      assert.equal(page.pageLimitReached, false);
      assert.equal(typeof page.nextCursor, "string");
      cursorToken = page.nextCursor;
    } else {
      assert.equal(page.hasMore, false);
      assert.equal(page.pageLimitReached, true);
      assert.equal(page.nextCursor, null);
    }
  }
  assert.equal(calls, TIKTOK_VIDEO_PREVIEW_MAX_PAGES);

  const tampered = `${cursorToken.slice(0, -1)}${cursorToken.endsWith("a") ? "b" : "a"}`;
  await assert.rejects(
    listTikTokSandboxVideos({ repository, config, cursorSigningKey, cursorToken: tampered, now: () => now }),
    assertErrorCode("INVALID_CURSOR"),
  );

  const { repository: freshRepository } = createRepository();
  await saveAuthorization(freshRepository);
  const first = await listTikTokSandboxVideos({
    repository: freshRepository, config, cursorSigningKey, now: () => now,
    fetchImplementation: async () => videoListResponse({ cursor: now - 1_000, hasMore: true }),
  });
  await assert.rejects(
    listTikTokSandboxVideos({
      repository: freshRepository,
      config,
      cursorSigningKey,
      cursorToken: first.nextCursor,
      now: () => now + 11 * 60_000,
    }),
    assertErrorCode("INVALID_CURSOR"),
  );
  await assert.rejects(
    listTikTokSandboxVideos({ repository, config, cursorSigningKey, cursorToken: "", now: () => now }),
    assertErrorCode("INVALID_CURSOR"),
  );
});

test("rejects a non-advancing TikTok cursor to prevent pagination loops", async () => {
  const { repository } = createRepository();
  await saveAuthorization(repository);
  const first = await listTikTokSandboxVideos({
    repository, config, cursorSigningKey, now: () => now,
    fetchImplementation: async () => videoListResponse({ cursor: now - 1_000, hasMore: true }),
  });
  await assert.rejects(
    listTikTokSandboxVideos({
      repository, config, cursorSigningKey, cursorToken: first.nextCursor, now: () => now,
      fetchImplementation: async () => videoListResponse({ cursor: now - 1_000, hasMore: true }),
    }),
    assertErrorCode("INVALID_TIKTOK_RESPONSE"),
  );
});
