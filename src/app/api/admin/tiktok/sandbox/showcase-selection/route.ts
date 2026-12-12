import { NextRequest, NextResponse } from "next/server.js";
import {
  ADMIN_CSRF_COOKIE,
  getTikTokAdminConfig,
  hasAdminSessionCookie,
  isSameOriginRequest,
  verifyCsrfToken,
} from "../../../../../../lib/tiktok-admin-auth.ts";
import {
  normalizeTikTokVideoMetadata,
  setTikTokShowcaseEditorial,
  TikTokShowcaseDataError,
  upsertTikTokShowcaseMetadata,
} from "../../../../../../lib/tiktok-showcase.ts";
import {
  getTikTokShowcaseRepository,
  TikTokShowcaseStoreError,
} from "../../../../../../lib/tiktok-showcase-store.ts";
import { getTikTokShowcaseSelectionFingerprint } from "../../../../../../lib/tiktok-showcase-publication.ts";

export const dynamic = "force-dynamic";

const MAX_REQUEST_BYTES = 16 * 1_024;

type SelectionAction = "list" | "select" | "deselect";

function jsonResponse(body: unknown, status = 200) {
  return NextResponse.json(body, {
    status,
    headers: { "Cache-Control": "no-store, max-age=0" },
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

async function readRequestBody(request: NextRequest): Promise<string | null> {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_REQUEST_BYTES) {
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

function validBodyKeys(body: Record<string, unknown>, action: SelectionAction): boolean {
  const allowed = action === "list" ? ["csrfToken", "action"]
    : action === "select" ? ["csrfToken", "action", "video"]
      : ["csrfToken", "action", "videoId"];
  return Object.keys(body).every((key) => allowed.includes(key)) &&
    allowed.every((key) => key in body);
}

function selectedIds(collection: Awaited<ReturnType<ReturnType<typeof getTikTokShowcaseRepository>["read"]>>) {
  return Object.entries(collection.editorialById)
    .sort(([firstId, first], [secondId, second]) => first.sortOrder - second.sortOrder || firstId.localeCompare(secondId))
    .map(([videoId]) => videoId);
}

export async function POST(request: NextRequest) {
  const admin = getTikTokAdminConfig();
  if (!admin) return jsonResponse({ error: "Admin access is not configured." }, 503);
  if (!isSameOriginRequest(request, admin.allowedOrigin)) return jsonResponse({ error: "Forbidden." }, 403);
  if (!hasAdminSessionCookie(request, admin.sessionKey)) return jsonResponse({ error: "Unauthorized." }, 401);
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
    return jsonResponse({ error: "Unsupported media type." }, 415);
  }

  const declaredLength = request.headers.get("content-length");
  if (declaredLength && (!/^\d+$/.test(declaredLength) || Number(declaredLength) > MAX_REQUEST_BYTES)) {
    return jsonResponse({ error: "Invalid request." }, 400);
  }

  let rawBody: string | null;
  try {
    rawBody = await readRequestBody(request);
  } catch {
    return jsonResponse({ error: "Invalid request." }, 400);
  }
  if (rawBody === null) return jsonResponse({ error: "Invalid request." }, 400);
  let body: unknown;
  try {
    body = JSON.parse(rawBody) as unknown;
  } catch {
    return jsonResponse({ error: "Invalid request." }, 400);
  }
  if (!isRecord(body) || (body.action !== "list" && body.action !== "select" && body.action !== "deselect")) {
    return jsonResponse({ error: "Invalid request." }, 400);
  }
  const action = body.action;
  if (!validBodyKeys(body, action)) return jsonResponse({ error: "Invalid request." }, 400);
  if (!verifyCsrfToken(body.csrfToken, request.cookies.get(ADMIN_CSRF_COOKIE)?.value)) {
    return jsonResponse({ error: "Request verification failed." }, 403);
  }

  let metadata: ReturnType<typeof normalizeTikTokVideoMetadata> | undefined;
  if (action === "select") {
    try {
      metadata = normalizeTikTokVideoMetadata(body.video);
    } catch (error) {
      if (error instanceof TikTokShowcaseDataError) return jsonResponse({ error: "Invalid video metadata." }, 400);
      return jsonResponse({ error: "Invalid request." }, 400);
    }
  }
  if (action === "deselect" && (typeof body.videoId !== "string" || !/^[0-9]{1,64}$/.test(body.videoId))) {
    return jsonResponse({ error: "Invalid video ID." }, 400);
  }

  try {
    // This route is intentionally bound to the Sandbox draft store only.
    const repository = getTikTokShowcaseRepository("sandbox");
    if (action === "list") {
      const selection = await repository.read();
      return jsonResponse({
        environment: "sandbox",
        selectedIds: selectedIds(selection),
        selectionFingerprint: getTikTokShowcaseSelectionFingerprint(selection),
      });
    }

    const collection = await repository.withLock(async (transaction) => {
      const current = await transaction.read();
      if (action === "select" && metadata) {
        const withMetadata = upsertTikTokShowcaseMetadata(current, [metadata]);
        const existingEditorial = current.editorialById[metadata.id];
        const nextOrder = existingEditorial?.sortOrder ??
          Object.values(current.editorialById).reduce((maximum, editorial) => Math.max(maximum, editorial.sortOrder), -1) + 1;
        const next = setTikTokShowcaseEditorial(withMetadata, metadata.id, existingEditorial ?? { sortOrder: nextOrder });
        await transaction.save(next);
        return next;
      }

      const videoId = body.videoId as string;
      if (!current.metadataById[videoId] || !current.editorialById[videoId]) return current;
      const next = setTikTokShowcaseEditorial(current, videoId, null);
      await transaction.save(next);
      return next;
    });
    return jsonResponse({
      environment: "sandbox",
      selectedIds: selectedIds(collection),
      selectionFingerprint: getTikTokShowcaseSelectionFingerprint(collection),
    });
  } catch (error) {
    if (error instanceof TikTokShowcaseDataError) return jsonResponse({ error: "Invalid showcase selection." }, 400);
    if (error instanceof TikTokShowcaseStoreError) return jsonResponse({ error: "Sandbox selection storage is unavailable." }, 503);
    return jsonResponse({ error: "Sandbox selection could not be updated." }, 503);
  }
}
