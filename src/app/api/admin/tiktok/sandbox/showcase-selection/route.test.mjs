import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { NextRequest } from "next/server.js";
import {
  ADMIN_CSRF_COOKIE,
  ADMIN_SESSION_COOKIE,
  createAdminSessionToken,
} from "../../../../../../lib/tiktok-admin-auth.ts";
import { POST } from "./route.ts";

const origin = "https://valentshop.netlify.app";
const sessionKey = randomBytes(32);
const csrfToken = randomBytes(32).toString("base64url");

process.env.TIKTOK_ADMIN_PASSWORD = "test-only-admin-password-not-a-secret";
process.env.TIKTOK_ADMIN_SESSION_SECRET = sessionKey.toString("base64url");
process.env.TIKTOK_ADMIN_ALLOWED_ORIGIN = origin;

function authorizedCookie() {
  return `${ADMIN_SESSION_COOKIE}=${createAdminSessionToken(sessionKey)}`;
}

function request({
  cookie = "",
  requestOrigin = origin,
  contentType = "application/json",
  body = { action: "list", csrfToken },
  contentLength,
} = {}) {
  const headers = {
    origin: requestOrigin,
    "content-type": contentType,
    cookie: `${cookie}; ${ADMIN_CSRF_COOKIE}=${csrfToken}`,
  };
  if (contentLength !== undefined) headers["content-length"] = String(contentLength);
  return new NextRequest(`${origin}/api/admin/tiktok/sandbox/showcase-selection`, {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

test("requires the administrative session before reading or writing selection", async () => {
  const response = await POST(request());
  assert.equal(response.status, 401);
  assert.equal(response.headers.get("cache-control"), "no-store, max-age=0");
});

test("rejects cross-origin requests before accessing the Sandbox selection store", async () => {
  const response = await POST(request({ cookie: authorizedCookie(), requestOrigin: "https://attacker.example" }));
  assert.equal(response.status, 403);
});

test("requires a valid CSRF token for selection actions", async () => {
  const response = await POST(request({
    cookie: authorizedCookie(),
    body: { action: "list", csrfToken: "invalid-csrf-token" },
  }));
  assert.equal(response.status, 403);
});

test("rejects unsupported content types, oversized bodies, and unexpected fields", async () => {
  const cookie = authorizedCookie();
  const mediaTypeResponse = await POST(request({ cookie, contentType: "text/plain", body: "{}" }));
  assert.equal(mediaTypeResponse.status, 415);

  const oversizedResponse = await POST(request({ cookie, body: " ".repeat(16_385), contentLength: 16_385 }));
  assert.equal(oversizedResponse.status, 400);

  const unexpectedFieldResponse = await POST(request({
    cookie,
    body: { action: "list", csrfToken, environment: "public" },
  }));
  assert.equal(unexpectedFieldResponse.status, 400);
});

test("validates video metadata before accepting a selection", async () => {
  const response = await POST(request({
    cookie: authorizedCookie(),
    body: {
      action: "select",
      csrfToken,
      video: {
        id: "7350000000000000001",
        share_url: "https://attacker.example/video/7350000000000000001",
      },
    },
  }));
  assert.equal(response.status, 400);
});
