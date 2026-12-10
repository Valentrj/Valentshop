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
  listTikTokSandboxVideos,
  TikTokSandboxVideosError,
} from "../../../../../../lib/tiktok-sandbox-videos.ts";

export const dynamic = "force-dynamic";

function jsonError(error: string, status: number) {
  return NextResponse.json({ error }, {
    status,
    headers: { "Cache-Control": "no-store, max-age=0" },
  });
}

export async function POST(request: NextRequest) {
  const admin = getTikTokAdminConfig();
  if (!admin) return jsonError("Admin access is not configured.", 503);
  if (!isSameOriginRequest(request, admin.allowedOrigin)) return jsonError("Forbidden.", 403);
  if (!hasAdminSessionCookie(request, admin.sessionKey)) return jsonError("Unauthorized.", 401);
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
    return jsonError("Unsupported media type.", 415);
  }
  const declaredLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declaredLength) && declaredLength > 2_048) return jsonError("Invalid request.", 400);

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonError("Invalid request.", 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return jsonError("Invalid request.", 400);
  const input = body as { csrfToken?: unknown; cursorToken?: unknown };
  if (Object.keys(body).some((key) => key !== "csrfToken" && key !== "cursorToken")) {
    return jsonError("Invalid request.", 400);
  }
  if (!verifyCsrfToken(input.csrfToken, request.cookies.get(ADMIN_CSRF_COOKIE)?.value)) {
    return jsonError("Request verification failed.", 403);
  }
  if (input.cursorToken !== undefined &&
    (typeof input.cursorToken !== "string" || input.cursorToken.length > 512)) {
    return jsonError("Invalid pagination cursor.", 400);
  }

  const sandboxConfig = getTikTokOAuthConfig(admin.allowedOrigin, "sandbox");
  if (!sandboxConfig) return jsonError("TikTok Sandbox is not configured.", 503);

  try {
    const page = await listTikTokSandboxVideos({
      repository: getTikTokAuthorizationRepository("sandbox"),
      config: sandboxConfig,
      cursorSigningKey: admin.sessionKey,
      cursorToken: input.cursorToken as string | undefined,
    });
    return NextResponse.json(page, { headers: { "Cache-Control": "no-store, max-age=0" } });
  } catch (error) {
    if (error instanceof TikTokSandboxVideosError) return jsonError(error.message, error.status);
    if (error instanceof TikTokAuthStoreError) return jsonError("Sandbox authorization storage is unavailable.", 503);
    return jsonError("TikTok Sandbox video preview is unavailable.", 502);
  }
}
