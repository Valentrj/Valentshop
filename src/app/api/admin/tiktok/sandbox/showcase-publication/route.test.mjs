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

function request({ cookie = "", requestOrigin = origin, body = { action: "publish", csrfToken, selectionFingerprint: "a".repeat(64) } } = {}) {
  return new NextRequest(`${origin}/api/admin/tiktok/sandbox/showcase-publication`, {
    method: "POST",
    headers: {
      origin: requestOrigin,
      "content-type": "application/json",
      cookie: `${cookie}; ${ADMIN_CSRF_COOKIE}=${csrfToken}`,
    },
    body: JSON.stringify(body),
  });
}

function authorizedCookie() {
  return `${ADMIN_SESSION_COOKIE}=${createAdminSessionToken(sessionKey)}`;
}

test("publication requires the admin session and does not expose details", async () => {
  const response = await POST(request());
  assert.equal(response.status, 401);
  assert.equal(response.headers.get("cache-control"), "no-store, max-age=0");
  assert.deepEqual(await response.json(), { error: "Unauthorized." });
});

test("publication and removal reject cross-origin requests and invalid CSRF", async () => {
  const cookie = authorizedCookie();
  assert.equal((await POST(request({ cookie, requestOrigin: "https://attacker.example" }))).status, 403);
  assert.equal((await POST(request({ cookie, body: { action: "remove", videoId: "7350000000000000001", csrfToken: "invalid" } }))).status, 403);
});

test("publishing accepts only a selection fingerprint and never browser-provided metadata or IDs", async () => {
  const cookie = authorizedCookie();
  const withMetadata = await POST(request({
    cookie,
    body: { action: "publish", csrfToken, selectionFingerprint: "a".repeat(64), videos: [{ id: "7350000000000000001" }] },
  }));
  assert.equal(withMetadata.status, 400);
  const withIds = await POST(request({
    cookie,
    body: { action: "publish", csrfToken, selectionFingerprint: "a".repeat(64), videoIds: ["7350000000000000001"] },
  }));
  assert.equal(withIds.status, 400);
});
