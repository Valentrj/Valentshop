import { NextRequest, NextResponse } from "next/server";
import { isIP } from "node:net";
import {
  ADMIN_CSRF_COOKIE,
  ADMIN_SESSION_COOKIE,
  ADMIN_SESSION_MAX_AGE_SECONDS,
  createAdminSessionToken,
  getTikTokAdminConfig,
  isSameOriginRequest,
  verifyAdminPassword,
  verifyCsrfToken,
} from "@/lib/tiktok-admin-auth";
import {
  AdminRateLimitError,
  getPersistentAdminRateLimiter,
} from "@/lib/tiktok-admin-rate-limit";

export const dynamic = "force-dynamic";

function jsonError(message: string, status: number, retryAfterSeconds?: number) {
  const response = NextResponse.json({ error: message }, {
    status,
    headers: { "Cache-Control": "no-store, max-age=0" },
  });
  if (retryAfterSeconds) response.headers.set("Retry-After", String(retryAfterSeconds));
  return response;
}

export async function POST(request: NextRequest) {
  const config = getTikTokAdminConfig();
  if (!config) return jsonError("Admin access is not configured.", 503);
  if (!isSameOriginRequest(request, config.allowedOrigin)) return jsonError("Forbidden.", 403);
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
    return jsonError("Unsupported media type.", 415);
  }

  const csrfCookie = request.cookies.get(ADMIN_CSRF_COOKIE)?.value;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonError("Invalid request.", 400);
  }
  if (!body || typeof body !== "object" || !verifyCsrfToken(
    (body as { csrfToken?: unknown }).csrfToken,
    csrfCookie,
  )) {
    return jsonError("Request verification failed.", 403);
  }

  const netlifyAddress = request.headers.get("x-nf-client-connection-ip") ?? "";
  const clientAddress = isIP(netlifyAddress) ? netlifyAddress : "unknown";
  const limiter = getPersistentAdminRateLimiter(config.sessionKey);
  let attempt: { allowed: boolean; retryAfterSeconds: number };
  try {
    attempt = await limiter.check(clientAddress);
  } catch (error) {
    if (error instanceof AdminRateLimitError) {
      return jsonError("Login is temporarily unavailable.", 503);
    }
    return jsonError("Login is temporarily unavailable.", 503);
  }
  if (!attempt.allowed) {
    return jsonError("Too many login attempts. Try again later.", 429, attempt.retryAfterSeconds);
  }

  const password = (body as { password?: unknown }).password;
  if (!verifyAdminPassword(password, config.password)) {
    try {
      attempt = await limiter.recordFailure(clientAddress);
    } catch {
      return jsonError("Login is temporarily unavailable.", 503);
    }
    if (!attempt.allowed) {
      return jsonError("Too many login attempts. Try again later.", 429, attempt.retryAfterSeconds);
    }
    const response = jsonError("Invalid credentials.", 401);
    response.cookies.set(ADMIN_CSRF_COOKIE, "", {
      httpOnly: true,
      secure: true,
      sameSite: "strict",
      path: "/",
      maxAge: 0,
    });
    return response;
  }

  const response = NextResponse.json({ ok: true }, {
    headers: { "Cache-Control": "no-store, max-age=0" },
  });
  response.cookies.set(ADMIN_SESSION_COOKIE, createAdminSessionToken(config.sessionKey), {
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: "/",
    maxAge: ADMIN_SESSION_MAX_AGE_SECONDS,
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
