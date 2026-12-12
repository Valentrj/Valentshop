import "server-only";
import { createHash } from "node:crypto";
import {
  normalizeTikTokShowcaseCollection,
  normalizeTikTokVideoMetadata,
  TikTokShowcaseDataError,
  type TikTokShowcaseCollection,
  type TikTokShowcaseVideoMetadata,
} from "./tiktok-showcase.ts";

export const TIKTOK_SHOWCASE_PUBLICATION_MAX_VIDEOS = 200;

export type ShowcasePublicationRepository = {
  read(): Promise<TikTokShowcaseCollection>;
  withLock<T>(operation: (transaction: {
    read(): Promise<TikTokShowcaseCollection>;
    save(collection: TikTokShowcaseCollection): Promise<void>;
  }) => Promise<T>): Promise<T>;
};

export type TikTokShowcasePublicationErrorCode =
  | "SELECTION_CHANGED"
  | "NO_SELECTED_VIDEOS"
  | "TOO_MANY_VIDEOS"
  | "VERIFIED_SET_INVALID";

export class TikTokShowcasePublicationError extends Error {
  readonly code: TikTokShowcasePublicationErrorCode;

  constructor(code: TikTokShowcasePublicationErrorCode) {
    super(code);
    this.name = "TikTokShowcasePublicationError";
    this.code = code;
  }
}

export function getSelectedTikTokShowcaseIds(collection: TikTokShowcaseCollection): string[] {
  return Object.entries(collection.editorialById)
    .sort(([firstId, first], [secondId, second]) => first.sortOrder - second.sortOrder || firstId.localeCompare(secondId))
    .map(([id]) => id);
}

/** Fingerprints only the persisted selection and editorial order, never client metadata. */
export function getTikTokShowcaseSelectionFingerprint(collection: TikTokShowcaseCollection): string {
  const normalized = normalizeTikTokShowcaseCollection(collection, "sandbox");
  const ordered = getSelectedTikTokShowcaseIds(normalized).map((id) => [id, normalized.editorialById[id]]);
  return createHash("sha256").update(JSON.stringify(ordered), "utf8").digest("hex");
}

/** Fetches and validates every selected item before locking/writing the public store. */
export async function publishTikTokShowcaseSelection(options: {
  sandboxRepository: ShowcasePublicationRepository;
  publicRepository: ShowcasePublicationRepository;
  expectedFingerprint: string;
  queryVideos(videoIds: string[]): Promise<unknown[]>;
}): Promise<{ count: number; publicCollection: TikTokShowcaseCollection }> {
  const snapshot = await options.sandboxRepository.read();
  const selectedIds = getSelectedTikTokShowcaseIds(snapshot);
  if (selectedIds.length === 0) throw new TikTokShowcasePublicationError("NO_SELECTED_VIDEOS");
  if (selectedIds.length > TIKTOK_SHOWCASE_PUBLICATION_MAX_VIDEOS) {
    throw new TikTokShowcasePublicationError("TOO_MANY_VIDEOS");
  }
  if (getTikTokShowcaseSelectionFingerprint(snapshot) !== options.expectedFingerprint) {
    throw new TikTokShowcasePublicationError("SELECTION_CHANGED");
  }

  // The callback is expected to query video/query, and must succeed for the complete set.
  const verifiedVideos = await options.queryVideos(selectedIds);

  try {
    const publicCollection = await options.sandboxRepository.withLock(async (sandboxTransaction) => {
      const currentSandbox = await sandboxTransaction.read();
      if (getTikTokShowcaseSelectionFingerprint(currentSandbox) !== options.expectedFingerprint) {
        throw new TikTokShowcasePublicationError("SELECTION_CHANGED");
      }
      return options.publicRepository.withLock(async (publicTransaction) => {
        const currentPublic = await publicTransaction.read();
        const candidate = mergeVerifiedTikTokShowcaseVideos(currentPublic, currentSandbox, verifiedVideos);
        await publicTransaction.save(candidate);
        return candidate;
      });
    });
    return { count: selectedIds.length, publicCollection };
  } catch (error) {
    if (error instanceof TikTokShowcasePublicationError) throw error;
    if (error instanceof TikTokShowcaseDataError && error.code === "INVALID_VIDEO_METADATA") {
      throw new TikTokShowcasePublicationError("VERIFIED_SET_INVALID");
    }
    if (error instanceof Error && error.message.startsWith("TikTok verification set")) {
      throw new TikTokShowcasePublicationError("VERIFIED_SET_INVALID");
    }
    throw error;
  }
}

/** Builds a public-store candidate only from Sandbox selection + TikTok-verified metadata. */
export function mergeVerifiedTikTokShowcaseVideos(
  publicInput: TikTokShowcaseCollection,
  sandboxInput: TikTokShowcaseCollection,
  verifiedInput: unknown[],
): TikTokShowcaseCollection {
  const currentPublic = normalizeTikTokShowcaseCollection(publicInput, "public");
  const sandbox = normalizeTikTokShowcaseCollection(sandboxInput, "sandbox");
  const ids = getSelectedTikTokShowcaseIds(sandbox);
  const verifiedById = new Map<string, TikTokShowcaseVideoMetadata>();
  for (const raw of verifiedInput) {
    const video = normalizeTikTokVideoMetadata(raw);
    if (!sandbox.editorialById[video.id] || verifiedById.has(video.id)) {
      throw new Error("TikTok verification set does not match the Sandbox selection.");
    }
    verifiedById.set(video.id, video);
  }
  if (verifiedById.size !== ids.length || ids.some((id) => !verifiedById.has(id))) {
    throw new Error("TikTok verification set is incomplete.");
  }

  const metadataById = { ...currentPublic.metadataById };
  const editorialById = { ...currentPublic.editorialById };
  let nextPublicSortOrder = Object.values(editorialById)
    .reduce((maximum, editorial) => Math.max(maximum, editorial.sortOrder), -1) + 1;
  ids.forEach((id) => {
    metadataById[id] = verifiedById.get(id)!;
    // Existing public editorial data is authoritative during metadata refreshes.
    // New items inherit Sandbox curation, appended in Sandbox's selected order.
    if (!editorialById[id]) {
      editorialById[id] = { ...sandbox.editorialById[id], sortOrder: nextPublicSortOrder };
      nextPublicSortOrder += 1;
    }
  });
  return normalizeTikTokShowcaseCollection({ metadataById, editorialById }, "public");
}

export function removePublishedTikTokShowcaseVideo(
  input: TikTokShowcaseCollection,
  videoId: string,
): TikTokShowcaseCollection {
  const collection = normalizeTikTokShowcaseCollection(input, "public");
  const metadataById = { ...collection.metadataById };
  const editorialById = { ...collection.editorialById };
  delete metadataById[videoId];
  delete editorialById[videoId];
  const orderedIds = Object.keys(editorialById)
    .sort((firstId, secondId) => editorialById[firstId].sortOrder - editorialById[secondId].sortOrder || firstId.localeCompare(secondId));
  orderedIds.forEach((id, index) => { editorialById[id] = { ...editorialById[id], sortOrder: index }; });
  return normalizeTikTokShowcaseCollection({ metadataById, editorialById }, "public");
}

export function toPublicTikTokShowcaseVideos(input: TikTokShowcaseCollection) {
  const collection = normalizeTikTokShowcaseCollection(input, "public");
  return Object.entries(collection.editorialById)
    .sort(([firstId, first], [secondId, second]) => first.sortOrder - second.sortOrder || firstId.localeCompare(secondId))
    .map(([id]) => {
      const video = collection.metadataById[id];
      return {
        id: video.id,
        ...(video.title ? { title: video.title } : {}),
        ...(video.description ? { description: video.description } : {}),
        ...(video.createTime ? { createTime: video.createTime } : {}),
        ...(video.coverImageUrl ? { coverImageUrl: video.coverImageUrl } : {}),
        ...(video.shareUrl ? { shareUrl: video.shareUrl } : {}),
        ...(video.embedLink ? { embedLink: video.embedLink } : {}),
        ...(video.duration !== undefined ? { duration: video.duration } : {}),
      };
    });
}
