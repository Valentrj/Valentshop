export type TikTokShowcaseEnvironment = "sandbox" | "public";

export type TikTokShowcaseVideoMetadata = {
  id: string;
  title?: string;
  description?: string;
  createTime?: number;
  coverImageUrl?: string;
  shareUrl?: string;
  embedLink?: string;
  duration?: number;
};

/** Presence in this map represents selection; metadata remains editorially neutral. */
export type TikTokShowcaseEditorial = {
  sortOrder: number;
  productId?: string;
};

export type TikTokShowcaseCollection = {
  metadataById: Record<string, TikTokShowcaseVideoMetadata>;
  editorialById: Record<string, TikTokShowcaseEditorial>;
};

export type TikTokShowcaseDataErrorCode =
  | "INVALID_VIDEO_METADATA"
  | "INVALID_EDITORIAL_DATA"
  | "INVALID_SHOWCASE_COLLECTION"
  | "UNSELECTED_PUBLIC_VIDEO";

const dataErrorMessages: Record<TikTokShowcaseDataErrorCode, string> = {
  INVALID_VIDEO_METADATA: "TikTok video metadata is invalid.",
  INVALID_EDITORIAL_DATA: "TikTok showcase editorial data is invalid.",
  INVALID_SHOWCASE_COLLECTION: "TikTok showcase collection is invalid.",
  UNSELECTED_PUBLIC_VIDEO: "Public showcase items must be explicitly selected.",
};

export class TikTokShowcaseDataError extends Error {
  readonly code: TikTokShowcaseDataErrorCode;

  constructor(code: TikTokShowcaseDataErrorCode) {
    super(dataErrorMessages[code]);
    this.name = "TikTokShowcaseDataError";
    this.code = code;
  }
}

const VIDEO_ID_PATTERN = /^[0-9]{1,64}$/;
const PRODUCT_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/i;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/g;

export function createEmptyTikTokShowcaseCollection(): TikTokShowcaseCollection {
  return { metadataById: {}, editorialById: {} };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function normalizeText(value: unknown, maximumLength: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new TikTokShowcaseDataError("INVALID_VIDEO_METADATA");
  const normalized = value.replace(CONTROL_CHARACTERS, " ").replace(/\s+/g, " ").trim();
  if (normalized.length > maximumLength) throw new TikTokShowcaseDataError("INVALID_VIDEO_METADATA");
  return normalized || undefined;
}

function normalizeSafeUrl(value: unknown, allowedHost: (hostname: string) => boolean): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || value.length > 4_096) {
    throw new TikTokShowcaseDataError("INVALID_VIDEO_METADATA");
  }
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:" || url.username || url.password || url.port || !allowedHost(url.hostname)) {
      throw new Error("Unsafe TikTok URL");
    }
    return url.toString();
  } catch {
    throw new TikTokShowcaseDataError("INVALID_VIDEO_METADATA");
  }
}

function isTikTokHost(hostname: string): boolean {
  return hostname === "tiktok.com" || hostname.endsWith(".tiktok.com");
}

function isTikTokCdnHost(hostname: string): boolean {
  return hostname === "tiktokcdn.com" || hostname.endsWith(".tiktokcdn.com") || hostname === "tiktokcdn-us.com";
}

export function normalizeTikTokVideoMetadata(
  value: unknown,
  options: { requireShareUrl?: boolean } = {},
): TikTokShowcaseVideoMetadata {
  if (!isRecord(value) || typeof value.id !== "string" || !VIDEO_ID_PATTERN.test(value.id)) {
    throw new TikTokShowcaseDataError("INVALID_VIDEO_METADATA");
  }

  const shareUrl = normalizeSafeUrl(value.shareUrl ?? value.share_url, isTikTokHost);
  const embedLink = normalizeSafeUrl(value.embedLink ?? value.embed_link, isTikTokHost);
  if (options.requireShareUrl && !shareUrl) throw new TikTokShowcaseDataError("INVALID_VIDEO_METADATA");

  const metadata: TikTokShowcaseVideoMetadata = { id: value.id };
  if (shareUrl) metadata.shareUrl = shareUrl;
  const title = normalizeText(value.title, 150);
  const description = normalizeText(value.description ?? value.video_description, 4_000);
  const coverImageUrl = normalizeSafeUrl(value.coverImageUrl ?? value.cover_image_url, isTikTokCdnHost);
  if (title) metadata.title = title;
  if (description) metadata.description = description;
  if (coverImageUrl) metadata.coverImageUrl = coverImageUrl;
  if (embedLink) metadata.embedLink = embedLink;

  const createTime = value.createTime ?? value.create_time;
  if (createTime !== undefined && createTime !== null) {
    if (!Number.isSafeInteger(createTime) || (createTime as number) <= 0) {
      throw new TikTokShowcaseDataError("INVALID_VIDEO_METADATA");
    }
    metadata.createTime = createTime as number;
  }

  if (value.duration !== undefined && value.duration !== null) {
    if (!Number.isSafeInteger(value.duration) || (value.duration as number) < 0 || (value.duration as number) > 86_400) {
      throw new TikTokShowcaseDataError("INVALID_VIDEO_METADATA");
    }
    metadata.duration = value.duration as number;
  }
  return metadata;
}

export function normalizeTikTokShowcaseEditorial(value: unknown): TikTokShowcaseEditorial {
  if (!isRecord(value) || !Number.isSafeInteger(value.sortOrder) ||
    (value.sortOrder as number) < 0 || (value.sortOrder as number) > 100_000) {
    throw new TikTokShowcaseDataError("INVALID_EDITORIAL_DATA");
  }
  const editorial: TikTokShowcaseEditorial = { sortOrder: value.sortOrder as number };
  if (value.productId !== undefined && value.productId !== null && value.productId !== "") {
    if (typeof value.productId !== "string" || value.productId.length > 100 || !PRODUCT_ID_PATTERN.test(value.productId)) {
      throw new TikTokShowcaseDataError("INVALID_EDITORIAL_DATA");
    }
    editorial.productId = value.productId;
  }
  return editorial;
}

export function normalizeTikTokShowcaseCollection(
  value: unknown,
  environment: TikTokShowcaseEnvironment,
): TikTokShowcaseCollection {
  if (!isRecord(value) || !isRecord(value.metadataById) || !isRecord(value.editorialById)) {
    throw new TikTokShowcaseDataError("INVALID_SHOWCASE_COLLECTION");
  }

  const metadataById: Record<string, TikTokShowcaseVideoMetadata> = {};
  for (const [key, rawMetadata] of Object.entries(value.metadataById)) {
    const metadata = normalizeTikTokVideoMetadata(rawMetadata, { requireShareUrl: environment === "public" });
    if (key !== metadata.id) throw new TikTokShowcaseDataError("INVALID_SHOWCASE_COLLECTION");
    metadataById[key] = metadata;
  }

  const editorialById: Record<string, TikTokShowcaseEditorial> = {};
  for (const [key, rawEditorial] of Object.entries(value.editorialById)) {
    if (!metadataById[key]) throw new TikTokShowcaseDataError("INVALID_SHOWCASE_COLLECTION");
    editorialById[key] = normalizeTikTokShowcaseEditorial(rawEditorial);
  }

  if (environment === "public" && Object.keys(metadataById).some((id) => !editorialById[id])) {
    throw new TikTokShowcaseDataError("UNSELECTED_PUBLIC_VIDEO");
  }
  return { metadataById, editorialById };
}

/** Upserts and deduplicates by TikTok ID without changing editorial decisions. */
export function upsertTikTokShowcaseMetadata(
  collection: TikTokShowcaseCollection,
  inputs: unknown[],
): TikTokShowcaseCollection {
  const normalized = normalizeTikTokShowcaseCollection(collection, "sandbox");
  const metadataById = { ...normalized.metadataById };
  for (const input of inputs) {
    const incoming = normalizeTikTokVideoMetadata(input);
    metadataById[incoming.id] = { ...metadataById[incoming.id], ...incoming };
  }
  return { metadataById, editorialById: normalized.editorialById };
}

/** Editorial membership is explicit; passing null removes a video's selection. */
export function setTikTokShowcaseEditorial(
  collection: TikTokShowcaseCollection,
  videoId: string,
  editorial: unknown | null,
): TikTokShowcaseCollection {
  if (!VIDEO_ID_PATTERN.test(videoId)) throw new TikTokShowcaseDataError("INVALID_EDITORIAL_DATA");
  const normalized = normalizeTikTokShowcaseCollection(collection, "sandbox");
  if (!normalized.metadataById[videoId]) throw new TikTokShowcaseDataError("INVALID_EDITORIAL_DATA");
  const editorialById = { ...normalized.editorialById };
  if (editorial === null) delete editorialById[videoId];
  else editorialById[videoId] = normalizeTikTokShowcaseEditorial(editorial);
  return { metadataById: normalized.metadataById, editorialById };
}
