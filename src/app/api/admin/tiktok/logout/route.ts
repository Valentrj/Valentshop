import { NextRequest, NextResponse } from "next/server";
import {
  ADMIN_CSRF_COOKIE,
  ADMIN_SESSION_COOKIE,
  getTikTokAdminConfig,
  hasAdminSessionCookie,
  isSameOriginRequest,
  verifyCsrfToken,
} from "@/lib/tiktok-admin-auth";

export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  const config = getTikTokAdminConfig();
  if (!config) {
    return NextResponse.json({ error: "Admin access is not configured." }, { status: 503 });
  }
  if (!isSameOriginRequest(request, config.allowedOrigin)) {
    return NextResponse.json({ error: "Forbidden." }, { status: 403 });
  }
  if (!hasAdminSessionCookie(request, config.sessionKey)) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
    return NextResponse.json({ error: "Unsupported media type." }, { status: 415 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  }
  if (!body || typeof body !== "object" || !verifyCsrfToken(
    (body as { csrfToken?: unknown }).csrfToken,
    request.cookies.get(ADMIN_CSRF_COOKIE)?.value,
  )) {
    return NextResponse.json({ error: "Request verification failed." }, { status: 403 });
  }

  const response = NextResponse.json({ ok: true }, {
    headers: { "Cache-Control": "no-store, max-age=0" },
  });
  response.cookies.set(ADMIN_SESSION_COOKIE, "", {
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: "/",
    maxAge: 0,
  });
  response.cookies.set(ADMIN_CSRF_COOKIE, "", {
    httpOnly: true,
    secure: true,
    sameSite: "strict",
    path: "/",
    maxAge: 0,
  });
  return response;
}
