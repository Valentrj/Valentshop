import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";
import type { TikTokAuthorization } from "./tiktok-auth-store.ts";
import type { createTikTokAuthorizationRepository } from "./tiktok-auth-store.ts";
import type { TikTokOAuthConfig } from "./tiktok-oauth.ts";
import { TIKTOK_TOKEN_ENDPOINT } from "./tiktok-oauth.ts";

export const TIKTOK_VIDEO_LIST_ENDPOINT = "https://open.tiktokapis.com/v2/video/list/";
export const TIKTOK_VIDEO_QUERY_ENDPOINT = "https://open.tiktokapis.com/v2/video/query/";
export const TIKTOK_VIDEO_LIST_FIELDS = [
  "id",
  "title",
  "video_description",
  "create_time",
  "cover_image_url",
  "share_url",
  "embed_link",
  "duration",
] as const;

export const TIKTOK_VIDEO_PAGE_SIZE = 20;
export const TIKTOK_VIDEO_QUERY_FIELDS = TIKTOK_VIDEO_LIST_FIELDS;
export const TIKTOK_VIDEO_PREVIEW_MAX_PAGES = 10;
export const TIKTOK_ACCESS_TOKEN_REFRESH_MARGIN_SECONDS = 5 * 60;

const TOKEN_REFRESH_TIMEOUT_MS = 4_500;
const VIDEO_LIST_TIMEOUT_MS = 8_000;
const RESPONSE_MAX_BYTES = 128 * 1_024;
const CURSOR_TOKEN_TTL_SECONDS = 10 * 60;

type AuthorizationRepository = ReturnType<typeof createTikTokAuthorizationRepository>;

export type TikTokVideoPreview = {
  id: string;
  title?: string;
  video_description?: string;
  create_time?: number;
  cover_image_url?: string;
  share_url?: string;
  embed_link?: string;
  duration?: number;
};

export type TikTokSandboxVideoPage = {
  environment: "sandbox";
  videos: TikTokVideoPreview[];
  nextCursor: string | null;
  hasMore: boolean;
  page: number;
  pageLimitReached: boolean;
};

export type TikTokSandboxVideosErrorCode =
  | "SANDBOX_NOT_CONNECTED"
  | "VIDEO_LIST_SCOPE_MISSING"
  | "REFRESH_TOKEN_EXPIRED"
  | "TOKEN_REFRESH_FAILED"
  | "VIDEO_LIST_FAILED"
  | "VIDEO_QUERY_FAILED"
  | "INVALID_CURSOR"
  | "INVALID_TIKTOK_RESPONSE"
  | "AUTHORIZATION_STORE_FAILED";

const safeMessages: Record<TikTokSandboxVideosErrorCode, string> = {
  SANDBOX_NOT_CONNECTED: "TikTok Sandbox não está conectado.",
  VIDEO_LIST_SCOPE_MISSING: "A autorização Sandbox não possui a permissão para listar vídeos.",
  REFRESH_TOKEN_EXPIRED: "A autorização Sandbox expirou. Reconecte a conta.",
  TOKEN_REFRESH_FAILED: "Não foi possível renovar a autorização Sandbox.",
  VIDEO_LIST_FAILED: "Não foi possível consultar vídeos do TikTok Sandbox.",
  VIDEO_QUERY_FAILED: "Não foi possível validar os vídeos no TikTok Sandbox.",
  INVALID_CURSOR: "A paginação expirou ou é inválida. Inicie uma nova consulta.",
  INVALID_TIKTOK_RESPONSE: "O TikTok retornou uma resposta inválida.",
  AUTHORIZATION_STORE_FAILED: "Não foi possível acessar a autorização Sandbox.",
};

export class TikTokSandboxVideosError extends Error {
  readonly code: TikTokSandboxVideosErrorCode;
  readonly status: number;

  constructor(code: TikTokSandboxVideosErrorCode) {
    super(safeMessages[code]);
    this.name = "TikTokSandboxVideosError";
    this.code = code;
    this.status = code === "SANDBOX_NOT_CONNECTED" || code === "VIDEO_LIST_SCOPE_MISSING" ||
      code === "REFRESH_TOKEN_EXPIRED" ? 409
      : code === "INVALID_CURSOR" ? 400
        : code === "AUTHORIZATION_STORE_FAILED" ? 503
          : 502;
  }
}

type CursorPayload = {
  version: 1;
  cursor: number;
  page: number;
  issuedAt: number;
};

function validCursor(value: unknown, now: number): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0 &&
    (value as number) <= now + 60_000;
}

function createCursorToken(payload: CursorPayload, signingKey: Buffer): string {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signature = createHmac("sha256", signingKey)
    .update("tiktok-sandbox-video-cursor-v1\0", "utf8")
    .update(encoded, "utf8")
    .digest("base64url");
  return `${encoded}.${signature}`;
}

function readCursorToken(token: string | undefined, signingKey: Buffer, nowSeconds: number): CursorPayload | null {
  if (!token || token.length > 512) return null;
  const parts = token.split(".");
  if (parts.length !== 2 || !/^[A-Za-z0-9_-]+$/.test(parts[0]) || !/^[A-Za-z0-9_-]{43}$/.test(parts[1])) {
    return null;
  }
  const suppliedSignature = Buffer.from(parts[1], "base64url");
  const expectedSignature = createHmac("sha256", signingKey)
    .update("tiktok-sandbox-video-cursor-v1\0", "utf8")
    .update(parts[0], "utf8")
    .digest();
  if (suppliedSignature.byteLength !== expectedSignature.byteLength || !timingSafeEqual(suppliedSignature, expectedSignature)) {
    return null;
  }

  try {
    const payload = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")) as Partial<CursorPayload>;
    if (
      payload.version !== 1 || !Number.isSafeInteger(payload.cursor) || (payload.cursor as number) <= 0 ||
      !Number.isSafeInteger(payload.page) || (payload.page as number) < 2 ||
      (payload.page as number) > TIKTOK_VIDEO_PREVIEW_MAX_PAGES ||
      !Number.isSafeInteger(payload.issuedAt) ||
      (payload.issuedAt as number) > nowSeconds + 60 ||
      nowSeconds - (payload.issuedAt as number) > CURSOR_TOKEN_TTL_SECONDS
    ) return null;
    return payload as CursorPayload;
  } catch {
    return null;
  }
}

async function readJsonResponse(response: Response): Promise<unknown | null> {
  const declaredLength = response.headers.get("content-length");
  if (declaredLength && Number(declaredLength) > RESPONSE_MAX_BYTES) return null;
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > RESPONSE_MAX_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(new TextDecoder().decode(Buffer.concat(chunks))) as unknown;
  } catch {
    return null;
  }
}

function parseRefreshedAuthorization(value: unknown, previous: TikTokAuthorization, now: number): TikTokAuthorization | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const data = value as Record<string, unknown>;
  if (
    typeof data.access_token !== "string" || !data.access_token || data.access_token.length > 8_192 ||
    typeof data.refresh_token !== "string" || !data.refresh_token || data.refresh_token.length > 8_192 ||
    data.open_id !== previous.openId || data.token_type !== "Bearer" || typeof data.scope !== "string" ||
    !Number.isSafeInteger(data.expires_in) || (data.expires_in as number) <= 0 ||
    !Number.isSafeInteger(data.refresh_expires_in) || (data.refresh_expires_in as number) <= 0
  ) return null;
  const scopes = [...new Set(data.scope.split(",").map((scope) => scope.trim()).filter(Boolean))];
  if (!previous.scopes.every((scope) => scopes.includes(scope))) return null;
  const nowSeconds = Math.floor(now / 1_000);
  const accessTokenExpiresAt = nowSeconds + (data.expires_in as number);
  const refreshTokenExpiresAt = nowSeconds + (data.refresh_expires_in as number);
  if (!Number.isSafeInteger(accessTokenExpiresAt) || !Number.isSafeInteger(refreshTokenExpiresAt)) return null;
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    accessTokenExpiresAt,
    refreshTokenExpiresAt,
    openId: previous.openId,
    scopes,
  };
}

async function acquireSandboxAccessToken(options: {
  repository: AuthorizationRepository;
  config: TikTokOAuthConfig;
  fetchImplementation: typeof fetch;
  now: () => number;
}): Promise<string> {
  let expectedFailure: TikTokSandboxVideosError | undefined;
  try {
    const authorization = await options.repository.withLock(async (transaction) => {
      const current = await transaction.read();
      if (!current) {
        expectedFailure = new TikTokSandboxVideosError("SANDBOX_NOT_CONNECTED");
        throw expectedFailure;
      }
      if (!current.scopes.includes("video.list")) {
        expectedFailure = new TikTokSandboxVideosError("VIDEO_LIST_SCOPE_MISSING");
        throw expectedFailure;
      }
      const nowSeconds = Math.floor(options.now() / 1_000);
      if (current.accessTokenExpiresAt > nowSeconds + TIKTOK_ACCESS_TOKEN_REFRESH_MARGIN_SECONDS) return current;
      if (current.refreshTokenExpiresAt <= nowSeconds) {
        expectedFailure = new TikTokSandboxVideosError("REFRESH_TOKEN_EXPIRED");
        throw expectedFailure;
      }

      let response: Response;
      try {
        response = await options.fetchImplementation(TIKTOK_TOKEN_ENDPOINT, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Accept: "application/json",
            "Cache-Control": "no-store",
          },
          body: new URLSearchParams({
            client_key: options.config.clientKey,
            client_secret: options.config.clientSecret,
            grant_type: "refresh_token",
            refresh_token: current.refreshToken,
          }).toString(),
          cache: "no-store",
          redirect: "error",
          signal: AbortSignal.timeout(TOKEN_REFRESH_TIMEOUT_MS),
        });
      } catch {
        expectedFailure = new TikTokSandboxVideosError("TOKEN_REFRESH_FAILED");
        throw expectedFailure;
      }
      if (!response.ok) {
        expectedFailure = new TikTokSandboxVideosError("TOKEN_REFRESH_FAILED");
        throw expectedFailure;
      }
      const payload = await readJsonResponse(response);
      const refreshed = parseRefreshedAuthorization(payload, current, options.now());
      if (!refreshed) {
        expectedFailure = new TikTokSandboxVideosError("TOKEN_REFRESH_FAILED");
        throw expectedFailure;
      }

      try {
        await transaction.save(refreshed);
      } catch {
        try {
          // The first write may have committed even if its response was lost.
          // Retrying the same rotated token under the held lock is safe.
          await transaction.save(refreshed);
        } catch {
          expectedFailure = new TikTokSandboxVideosError("AUTHORIZATION_STORE_FAILED");
          throw expectedFailure;
        }
      }
      return refreshed;
    });
    return authorization.accessToken;
  } catch {
    if (expectedFailure) throw expectedFailure;
    throw new TikTokSandboxVideosError("AUTHORIZATION_STORE_FAILED");
  }
}

function safeTikTokUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 4_096) return undefined;
  try {
    const url = new URL(value);
    const hostAllowed = url.hostname === "tiktok.com" || url.hostname.endsWith(".tiktok.com") ||
      url.hostname === "tiktokcdn.com" || url.hostname.endsWith(".tiktokcdn.com") ||
      url.hostname === "tiktokcdn-us.com";
    return url.protocol === "https:" && hostAllowed ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

function optionalText(value: unknown, maximumLength: number): string | undefined {
  return typeof value === "string" && value.length <= maximumLength ? value : undefined;
}

function parseVideos(value: unknown): TikTokVideoPreview[] | null {
  if (!Array.isArray(value) || value.length > TIKTOK_VIDEO_PAGE_SIZE) return null;
  const videos: TikTokVideoPreview[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const video = item as Record<string, unknown>;
    if (typeof video.id !== "string" || !video.id || video.id.length > 64) return null;
    const parsed: TikTokVideoPreview = { id: video.id };
    const title = optionalText(video.title, 500);
    const description = optionalText(video.video_description, 4_000);
    if (title !== undefined) parsed.title = title;
    if (description !== undefined) parsed.video_description = description;
    if (Number.isSafeInteger(video.create_time) && (video.create_time as number) > 0) {
      parsed.create_time = video.create_time as number;
    }
    const coverImageUrl = safeTikTokUrl(video.cover_image_url);
    const shareUrl = safeTikTokUrl(video.share_url);
    const embedLink = safeTikTokUrl(video.embed_link);
    if (coverImageUrl) parsed.cover_image_url = coverImageUrl;
    if (shareUrl) parsed.share_url = shareUrl;
    if (embedLink) parsed.embed_link = embedLink;
    if (Number.isSafeInteger(video.duration) && (video.duration as number) >= 0) {
      parsed.duration = video.duration as number;
    }
    videos.push(parsed);
  }
  return videos;
}

export async function listTikTokSandboxVideos(options: {
  repository: AuthorizationRepository;
  config: TikTokOAuthConfig;
  cursorToken?: string;
  cursorSigningKey: Buffer;
  fetchImplementation?: typeof fetch;
  now?: () => number;
}): Promise<TikTokSandboxVideoPage> {
  const now = options.now ?? Date.now;
  const nowSeconds = Math.floor(now() / 1_000);
  const cursorPayload = options.cursorToken
    ? readCursorToken(options.cursorToken, options.cursorSigningKey, nowSeconds)
    : null;
  if (options.cursorToken !== undefined && !cursorPayload) throw new TikTokSandboxVideosError("INVALID_CURSOR");

  const fetchImplementation = options.fetchImplementation ?? globalThis.fetch;
  const accessToken = await acquireSandboxAccessToken({
    repository: options.repository,
    config: options.config,
    fetchImplementation,
    now,
  });

  const url = new URL(TIKTOK_VIDEO_LIST_ENDPOINT);
  url.searchParams.set("fields", TIKTOK_VIDEO_LIST_FIELDS.join(","));
  const requestBody: { max_count: number; cursor?: number } = { max_count: TIKTOK_VIDEO_PAGE_SIZE };
  if (cursorPayload) requestBody.cursor = cursorPayload.cursor;
  let response: Response;
  try {
    response = await fetchImplementation(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        Accept: "application/json",
        "Cache-Control": "no-store",
      },
      body: JSON.stringify(requestBody),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(VIDEO_LIST_TIMEOUT_MS),
    });
  } catch {
    throw new TikTokSandboxVideosError("VIDEO_LIST_FAILED");
  }
  if (!response.ok) throw new TikTokSandboxVideosError("VIDEO_LIST_FAILED");

  const payload = await readJsonResponse(response);
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new TikTokSandboxVideosError("INVALID_TIKTOK_RESPONSE");
  }
  const root = payload as Record<string, unknown>;
  if (root.error !== undefined && (!root.error || typeof root.error !== "object" ||
    (root.error as Record<string, unknown>).code !== "ok")) {
    throw new TikTokSandboxVideosError("VIDEO_LIST_FAILED");
  }
  if (!root.data || typeof root.data !== "object" || Array.isArray(root.data)) {
    throw new TikTokSandboxVideosError("INVALID_TIKTOK_RESPONSE");
  }
  const data = root.data as Record<string, unknown>;
  const videos = parseVideos(data.videos);
  if (!videos || typeof data.has_more !== "boolean" || !Number.isSafeInteger(data.cursor) || (data.cursor as number) < 0) {
    throw new TikTokSandboxVideosError("INVALID_TIKTOK_RESPONSE");
  }
  const previousCursor = cursorPayload?.cursor ?? 0;
  if (data.has_more && (!validCursor(data.cursor, now()) ||
    (cursorPayload ? (data.cursor as number) >= previousCursor : (data.cursor as number) === previousCursor))) {
    throw new TikTokSandboxVideosError("INVALID_TIKTOK_RESPONSE");
  }

  const page = cursorPayload?.page ?? 1;
  const pageLimitReached = data.has_more && page >= TIKTOK_VIDEO_PREVIEW_MAX_PAGES;
  const hasMore = data.has_more && !pageLimitReached;
  const nextCursor = hasMore
    ? createCursorToken({ version: 1, cursor: data.cursor as number, page: page + 1, issuedAt: nowSeconds }, options.cursorSigningKey)
    : null;
  return { environment: "sandbox", videos, nextCursor, hasMore, page, pageLimitReached };
}

/** Revalidates persisted Sandbox selections through the official video/query API. */
export async function queryTikTokSandboxVideosByIds(options: {
  repository: AuthorizationRepository;
  config: TikTokOAuthConfig;
  videoIds: string[];
  fetchImplementation?: typeof fetch;
  now?: () => number;
}): Promise<TikTokVideoPreview[]> {
  if (options.videoIds.length > 200 || options.videoIds.some((id) => !/^[0-9]{1,64}$/.test(id)) ||
    new Set(options.videoIds).size !== options.videoIds.length) {
    throw new TikTokSandboxVideosError("INVALID_TIKTOK_RESPONSE");
  }
  if (options.videoIds.length === 0) return [];

  const now = options.now ?? Date.now;
  const fetchImplementation = options.fetchImplementation ?? globalThis.fetch;
  const accessToken = await acquireSandboxAccessToken({
    repository: options.repository,
    config: options.config,
    fetchImplementation,
    now,
  });
  const verified: TikTokVideoPreview[] = [];
  for (let offset = 0; offset < options.videoIds.length; offset += TIKTOK_VIDEO_PAGE_SIZE) {
    const batch = options.videoIds.slice(offset, offset + TIKTOK_VIDEO_PAGE_SIZE);
    const url = new URL(TIKTOK_VIDEO_QUERY_ENDPOINT);
    url.searchParams.set("fields", TIKTOK_VIDEO_QUERY_FIELDS.join(","));
    let response: Response;
    try {
      response = await fetchImplementation(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
          Accept: "application/json",
          "Cache-Control": "no-store",
        },
        body: JSON.stringify({ filters: { video_ids: batch } }),
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(VIDEO_LIST_TIMEOUT_MS),
      });
    } catch {
      throw new TikTokSandboxVideosError("VIDEO_QUERY_FAILED");
    }
    if (!response.ok) throw new TikTokSandboxVideosError("VIDEO_QUERY_FAILED");
    const payload = await readJsonResponse(response);
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new TikTokSandboxVideosError("INVALID_TIKTOK_RESPONSE");
    }
    const root = payload as Record<string, unknown>;
    if (root.error !== undefined && (!root.error || typeof root.error !== "object" ||
      (root.error as Record<string, unknown>).code !== "ok")) {
      throw new TikTokSandboxVideosError("VIDEO_QUERY_FAILED");
    }
    if (!root.data || typeof root.data !== "object" || Array.isArray(root.data) ||
      !Array.isArray((root.data as Record<string, unknown>).videos)) {
      throw new TikTokSandboxVideosError("INVALID_TIKTOK_RESPONSE");
    }
    const batchVideos = parseVideos((root.data as Record<string, unknown>).videos);
    if (!batchVideos || batchVideos.length !== batch.length) {
      throw new TikTokSandboxVideosError("INVALID_TIKTOK_RESPONSE");
    }
    const returnedIds = new Set(batchVideos.map((video) => video.id));
    if (returnedIds.size !== batch.length || batch.some((id) => !returnedIds.has(id))) {
      throw new TikTokSandboxVideosError("INVALID_TIKTOK_RESPONSE");
    }
    verified.push(...batchVideos);
  }
  return verified;
}
