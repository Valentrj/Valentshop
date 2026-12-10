import { NextRequest, NextResponse } from "next/server";
import {
  getTikTokAdminConfig,
  hasAdminSessionCookie,
  isSameOriginRequest,
} from "@/lib/tiktok-admin-auth";
import { getTikTokAuthorizationRepository } from "@/lib/tiktok-auth-store";
import { logTikTokOAuthFailure } from "@/lib/tiktok-oauth-diagnostics";
import {
  buildTikTokAuthorizationUrl,
  createTikTokOAuthState,
  getTikTokOAuthConfig,
  hashTikTokOAuthState,
  TIKTOK_OAUTH_STATE_COOKIE,
  TIKTOK_OAUTH_STATE_TTL_SECONDS,
} from "@/lib/tiktok-oauth";

export const dynamic = "force-dynamic";

function redirectToAdmin(origin: string, status: string, clearState = false) {
  const response = NextResponse.redirect(new URL(`/admin/tiktok?oauth=${status}`, origin), 303);
  response.headers.set("Cache-Control", "no-store, max-age=0");
  if (clearState) response.cookies.set(TIKTOK_OAUTH_STATE_COOKIE, "", {
    httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: 0,
  });
  return response;
}

export async function GET(request: NextRequest) {
  const admin = getTikTokAdminConfig();
  if (!admin || !hasAdminSessionCookie(request, admin.sessionKey)) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401, headers: { "Cache-Control": "no-store" } });
  }
  if (!isSameOriginRequest(request, admin.allowedOrigin, true)) {
    return NextResponse.json({ error: "Forbidden." }, { status: 403, headers: { "Cache-Control": "no-store" } });
  }

  const requestedEnvironments = request.nextUrl.searchParams.getAll("environment");
  if (requestedEnvironments.length > 1 || (requestedEnvironments.length === 1 && requestedEnvironments[0] !== "sandbox")) {
    return NextResponse.json({ error: "Invalid OAuth environment." }, { status: 400, headers: { "Cache-Control": "no-store" } });
  }
  const environment = requestedEnvironments[0] === "sandbox" ? "sandbox" : "production";
  let stage = "configuration";
  try {
    const config = getTikTokOAuthConfig(admin.allowedOrigin, environment);
    if (!config) {
      logTikTokOAuthFailure("configuration", undefined, "CONFIGURATION_INVALID");
      return redirectToAdmin(admin.allowedOrigin, "error");
    }
    stage = "state_creation";
    const state = createTikTokOAuthState();
    const expiresAt = Date.now() + TIKTOK_OAUTH_STATE_TTL_SECONDS * 1_000;
    stage = "state_registration";
    const repository = getTikTokAuthorizationRepository();
    await repository.withLock((transaction) =>
      transaction.registerOAuthState(hashTikTokOAuthState(state), expiresAt, environment),
    );

    stage = "authorization_redirect";
    const response = NextResponse.redirect(buildTikTokAuthorizationUrl(config, state), 303);
    response.headers.set("Cache-Control", "no-store, max-age=0");
    response.headers.set("Referrer-Policy", "no-referrer");
    response.cookies.set(TIKTOK_OAUTH_STATE_COOKIE, state, {
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      path: "/",
      maxAge: TIKTOK_OAUTH_STATE_TTL_SECONDS,
    });
    return response;
  } catch (error) {
    logTikTokOAuthFailure(stage, error);
    return redirectToAdmin(admin.allowedOrigin, "error", true);
  }
}
