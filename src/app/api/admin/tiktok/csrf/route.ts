import { NextRequest, NextResponse } from "next/server";
import {
  ADMIN_CSRF_COOKIE,
  ADMIN_CSRF_MAX_AGE_SECONDS,
  createCsrfToken,
  getTikTokAdminConfig,
  isSameOriginRequest,
} from "@/lib/tiktok-admin-auth";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const config = getTikTokAdminConfig();
  if (!config) {
    return NextResponse.json({ error: "Admin access is not configured." }, { status: 503 });
  }
  if (!isSameOriginRequest(request, config.allowedOrigin, true)) {
    return NextResponse.json({ error: "Forbidden." }, { status: 403 });
  }

  const token = createCsrfToken();
  const response = NextResponse.json({ csrfToken: token }, {
    headers: { "Cache-Control": "no-store, max-age=0" },
  });
  response.cookies.set(ADMIN_CSRF_COOKIE, token, {
    httpOnly: true,
    secure: true,
    sameSite: "strict",
    path: "/",
    maxAge: ADMIN_CSRF_MAX_AGE_SECONDS,
  });
  return response;
}
