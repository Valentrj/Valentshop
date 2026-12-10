import { NextRequest, NextResponse } from "next/server";
import {
  getTikTokAdminConfig,
  hasAdminSessionCookie,
} from "@/lib/tiktok-admin-auth";
import { getTikTokAuthorizationRepository } from "@/lib/tiktok-auth-store";
import { logTikTokOAuthFailure } from "@/lib/tiktok-oauth-diagnostics";
import {
  completeTikTokOAuthCallback,
  getTikTokOAuthConfig,
  TIKTOK_OAUTH_STATE_COOKIE,
} from "@/lib/tiktok-oauth";

export const dynamic = "force-dynamic";

function redirectToAdmin(origin: string, status: "connected" | "error", environment?: "production" | "sandbox") {
  const target = new URL(`/admin/tiktok?oauth=${status}`, origin);
  if (environment) target.searchParams.set("oauthEnvironment", environment);
  const response = NextResponse.redirect(target, 303);
  response.headers.set("Cache-Control", "no-store, max-age=0");
  response.headers.set("Referrer-Policy", "no-referrer");
  response.cookies.set(TIKTOK_OAUTH_STATE_COOKIE, "", {
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: "/",
    maxAge: 0,
  });
  return response;
}

export async function GET(request: NextRequest) {
  const admin = getTikTokAdminConfig();
  if (!admin || !hasAdminSessionCookie(request, admin.sessionKey)) {
    const response = NextResponse.redirect(new URL("/admin/tiktok?oauth=error", request.url), 303);
    response.headers.set("Cache-Control", "no-store, max-age=0");
    response.headers.set("Referrer-Policy", "no-referrer");
    response.cookies.set(TIKTOK_OAUTH_STATE_COOKIE, "", {
      httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: 0,
    });
    return response;
  }

  const stage = "state_repository_initialization";
  try {
    const stateRepository = getTikTokAuthorizationRepository("production");
    let callbackEnvironment: "production" | "sandbox" | undefined;
    const connected = await completeTikTokOAuthCallback({
      params: request.nextUrl.searchParams,
      cookieState: request.cookies.get(TIKTOK_OAUTH_STATE_COOKIE)?.value,
      stateRepository,
      getConfig: (environment) => getTikTokOAuthConfig(admin.allowedOrigin, environment),
      getRepository: (environment) => getTikTokAuthorizationRepository(environment),
      onEnvironment: (environment) => { callbackEnvironment = environment; },
      onError: logTikTokOAuthFailure,
    });
    return redirectToAdmin(admin.allowedOrigin, connected ? "connected" : "error", callbackEnvironment);
  } catch (error) {
    logTikTokOAuthFailure(stage, error);
    return redirectToAdmin(admin.allowedOrigin, "error");
  }
}
