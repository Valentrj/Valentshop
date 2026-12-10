import { NextRequest, NextResponse } from "next/server";
import {
  getTikTokAdminConfig,
  hasAdminSessionCookie,
} from "@/lib/tiktok-admin-auth";
import { getTikTokAuthorizationRepository } from "@/lib/tiktok-auth-store";
import {
  completeTikTokOAuthCallback,
  getTikTokOAuthConfig,
  TIKTOK_OAUTH_STATE_COOKIE,
} from "@/lib/tiktok-oauth";

export const dynamic = "force-dynamic";

function redirectToAdmin(origin: string, status: "connected" | "error") {
  const response = NextResponse.redirect(new URL(`/admin/tiktok?oauth=${status}`, origin), 303);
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

  try {
    const config = getTikTokOAuthConfig(admin.allowedOrigin);
    if (!config) return redirectToAdmin(admin.allowedOrigin, "error");
    const repository = getTikTokAuthorizationRepository();
    const connected = await completeTikTokOAuthCallback({
      params: request.nextUrl.searchParams,
      cookieState: request.cookies.get(TIKTOK_OAUTH_STATE_COOKIE)?.value,
      config,
      repository,
    });
    return redirectToAdmin(admin.allowedOrigin, connected ? "connected" : "error");
  } catch {
    return redirectToAdmin(admin.allowedOrigin, "error");
  }
}
