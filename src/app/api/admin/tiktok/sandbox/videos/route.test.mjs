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
const sessionKeyEncoded = sessionKey.toString("base64url");
const csrfToken = randomBytes(32).toString("base64url");

process.env.TIKTOK_ADMIN_PASSWORD = "test-only-admin-password-not-a-secret";
process.env.TIKTOK_ADMIN_SESSION_SECRET = sessionKeyEncoded;
process.env.TIKTOK_ADMIN_ALLOWED_ORIGIN = origin;

function request({ cookie = "", requestOrigin = origin, bodyCsrf = csrfToken, body = {} } = {}) {
  const csrfCookie = `; ${ADMIN_CSRF_COOKIE}=${csrfToken}`;
  return new NextRequest(`${origin}/api/admin/tiktok/sandbox/videos`, {
    method: "POST",
    headers: {
      origin: requestOrigin,
      "content-type": "application/json",
      cookie: `${cookie}${csrfCookie}`,
    },
    body: JSON.stringify({ csrfToken: bodyCsrf, ...body }),
  });
}

function authorizedCookie() {
  return `${ADMIN_SESSION_COOKIE}=${createAdminSessionToken(sessionKey)}`;
}

test("returns 401 without the administrative session", async () => {
  const response = await POST(request());
  assert.equal(response.status, 401);
  assert.equal(response.headers.get("cache-control"), "no-store, max-age=0");
});

test("rejects cross-origin requests before accessing Sandbox services", async () => {
  const response = await POST(request({ cookie: authorizedCookie(), requestOrigin: "https://attacker.example" }));
  assert.equal(response.status, 403);
});

test("requires a valid CSRF token for an authenticated Sandbox request", async () => {
  const response = await POST(request({ cookie: authorizedCookie(), bodyCsrf: "wrong-csrf-token" }));
  assert.equal(response.status, 403);
});

test("rejects oversized cursor inputs before calling TikTok or loading authorization", async () => {
  const response = await POST(request({
    cookie: authorizedCookie(),
    body: { cursorToken: "x".repeat(513) },
  }));
  assert.equal(response.status, 400);
});

test("rejects attempts to choose an environment in the request body", async () => {
  const response = await POST(request({
    cookie: authorizedCookie(),
    body: { environment: "production" },
  }));
  assert.equal(response.status, 400);
});

test("accepts only a JSON body for pagination requests", async () => {
  const req = new NextRequest(`${origin}/api/admin/tiktok/sandbox/videos`, {
    method: "POST",
    headers: {
      origin,
      cookie: `${authorizedCookie()}; ${ADMIN_CSRF_COOKIE}=${csrfToken}`,
      "content-type": "text/plain",
    },
    body: "not json",
  });
  const response = await POST(req);
  assert.equal(response.status, 415);
});
