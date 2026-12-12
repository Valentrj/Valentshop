import { NextRequest, NextResponse } from "next/server.js";
import {
  ADMIN_CSRF_COOKIE,
  getTikTokAdminConfig,
  hasAdminSessionCookie,
  isSameOriginRequest,
  verifyCsrfToken,
} from "../../../../../../lib/tiktok-admin-auth.ts";
import { getTikTokAuthorizationRepository, TikTokAuthStoreError } from "../../../../../../lib/tiktok-auth-store.ts";
import { getTikTokOAuthConfig } from "../../../../../../lib/tiktok-oauth.ts";
import {
  publishTikTokShowcaseSelection,
  removePublishedTikTokShowcaseVideo,
  TikTokShowcasePublicationError,
  toPublicTikTokShowcaseVideos,
} from "../../../../../../lib/tiktok-showcase-publication.ts";
import { getTikTokShowcaseRepository, TikTokShowcaseStoreError } from "../../../../../../lib/tiktok-showcase-store.ts";
import { queryTikTokSandboxVideosByIds, TikTokSandboxVideosError } from "../../../../../../lib/tiktok-sandbox-videos.ts";

export const dynamic = "force-dynamic";

type Action = "publish" | "remove" | "list";
const MAX_BODY_BYTES = 8_192;


function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store, max-age=0" } });
}

async function readLimitedBody(request: NextRequest): Promise<string | null> {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BODY_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } finally {
    reader.releaseLock();
  }
}

export async function POST(request: NextRequest) {
  const admin = getTikTokAdminConfig();
  if (!admin) return json({ error: "Admin access is not configured." }, 503);
  if (!isSameOriginRequest(request, admin.allowedOrigin)) return json({ error: "Forbidden." }, 403);
  if (!hasAdminSessionCookie(request, admin.sessionKey)) return json({ error: "Unauthorized." }, 401);
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
    return json({ error: "Unsupported media type." }, 415);
  }
  const declaredLength = request.headers.get("content-length");
  if (declaredLength && (!/^\d+$/.test(declaredLength) || Number(declaredLength) > MAX_BODY_BYTES)) {
    return json({ error: "Invalid request." }, 400);
  }
  let rawBody: string | null;
  try {
    rawBody = await readLimitedBody(request);
  } catch {
    return json({ error: "Invalid request." }, 400);
  }
  if (rawBody === null) return json({ error: "Invalid request." }, 400);
  let body: unknown;
  try {
    body = JSON.parse(rawBody) as unknown;
  } catch {
    return json({ error: "Invalid request." }, 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "Invalid request." }, 400);
  const input = body as Record<string, unknown>;
  if (input.action !== "publish" && input.action !== "remove" && input.action !== "list") return json({ error: "Invalid request." }, 400);
  const action = input.action as Action;
  const expectedKeys = action === "publish"
    ? ["action", "csrfToken", "selectionFingerprint"]
    : action === "remove" ? ["action", "csrfToken", "videoId"] : ["action", "csrfToken"];
  if (Object.keys(input).some((key) => !expectedKeys.includes(key)) || expectedKeys.some((key) => !(key in input))) {
    return json({ error: "Invalid request." }, 400);
  }
  if (!verifyCsrfToken(input.csrfToken, request.cookies.get(ADMIN_CSRF_COOKIE)?.value)) {
    return json({ error: "Request verification failed." }, 403);
  }

  if (action === "publish" &&
    (typeof input.selectionFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(input.selectionFingerprint))) {
    return json({ error: "Selection confirmation is invalid. Reload the Sandbox selection and confirm again." }, 400);
  }
  if (action === "remove" && (typeof input.videoId !== "string" || !/^[0-9]{1,64}$/.test(input.videoId))) {
    return json({ error: "Invalid video ID." }, 400);
  }

  try {
    const publicRepository = getTikTokShowcaseRepository("public");
    if (action === "list") {
      return json({ videos: toPublicTikTokShowcaseVideos(await publicRepository.read()) });
    }
    if (action === "remove") {
      const updated = await publicRepository.withLock(async (transaction) => {
        const current = await transaction.read();
        const next = removePublishedTikTokShowcaseVideo(current, input.videoId as string);
        if (current.metadataById[input.videoId as string]) await transaction.save(next);
        return next;
      });
      return json({ published: false, videoId: input.videoId, count: Object.keys(updated.editorialById).length });
    }

    // The browser submits only a confirmation fingerprint. IDs and editorial data are read from Sandbox Blobs.
    const sandboxRepository = getTikTokShowcaseRepository("sandbox");
    const sandboxConfig = getTikTokOAuthConfig(admin.allowedOrigin, "sandbox");
    if (!sandboxConfig) return json({ error: "TikTok Sandbox is not configured." }, 503);
    const publication = await publishTikTokShowcaseSelection({
      sandboxRepository,
      publicRepository,
      expectedFingerprint: input.selectionFingerprint as string,
      queryVideos: (videoIds) => queryTikTokSandboxVideosByIds({
        repository: getTikTokAuthorizationRepository("sandbox"),
        config: sandboxConfig,
        videoIds,
      }),
    });
    return json({ published: true, count: publication.count, videos: Object.keys(publication.publicCollection.editorialById).length });
  } catch (error) {
    if (error instanceof TikTokShowcasePublicationError) {
      const messages = {
        SELECTION_CHANGED: "The Sandbox selection changed. Review it and confirm publication again.",
        NO_SELECTED_VIDEOS: "No Sandbox videos are selected for publication.",
        TOO_MANY_VIDEOS: "The selected video count exceeds the publication limit.",
        VERIFIED_SET_INVALID: "TikTok verification did not return the complete selected video set.",
      } as const;
      const status = error.code === "SELECTION_CHANGED" || error.code === "NO_SELECTED_VIDEOS" || error.code === "TOO_MANY_VIDEOS" ? 409 : 502;
      return json({ error: messages[error.code] }, status);
    }
    if (error instanceof TikTokSandboxVideosError) return json({ error: error.message }, error.status);
    if (error instanceof TikTokAuthStoreError) return json({ error: "Sandbox authorization storage is unavailable." }, 503);
    if (error instanceof TikTokShowcaseStoreError) return json({ error: "Showcase storage is temporarily unavailable." }, 503);
    return json({ error: "TikTok Sandbox publication could not be completed." }, 502);
  }
}
