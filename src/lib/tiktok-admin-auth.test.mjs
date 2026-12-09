import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import {
  ADMIN_SESSION_MAX_AGE_SECONDS,
  createAdminSessionToken,
  createCsrfToken,
  isSameOriginRequest,
  verifyAdminPassword,
  verifyAdminSessionToken,
  verifyCsrfToken,
} from "./tiktok-admin-auth.ts";

const key = randomBytes(32);
const now = 1_900_000_000_000;

test("admin sessions are signed, time-limited, and reject tampering", () => {
  const token = createAdminSessionToken(key, now);
  assert.equal(verifyAdminSessionToken(token, key, now + 1_000), true);
  assert.equal(verifyAdminSessionToken(`${token}x`, key, now + 1_000), false);
  assert.equal(verifyAdminSessionToken(token, randomBytes(32), now + 1_000), false);
  assert.equal(verifyAdminSessionToken(token, key, now + (ADMIN_SESSION_MAX_AGE_SECONDS + 1) * 1_000), false);
});

test("password comparison and CSRF verification fail closed", () => {
  assert.equal(verifyAdminPassword("a-long-admin-password-value", "a-long-admin-password-value"), true);
  assert.equal(verifyAdminPassword("wrong", "a-long-admin-password-value"), false);
  assert.equal(verifyAdminPassword(42, "a-long-admin-password-value"), false);

  const token = createCsrfToken();
  assert.equal(verifyCsrfToken(token, token), true);
  assert.equal(verifyCsrfToken(`${token}x`, token), false);
  assert.equal(verifyCsrfToken(token, undefined), false);
});

test("mutating requests require an exact allowed Origin", () => {
  const request = new Request("https://valentshop.netlify.app/api/admin/tiktok/login", {
    method: "POST",
    headers: { origin: "https://valentshop.netlify.app" },
  });
  const otherOrigin = new Request("https://valentshop.netlify.app/api/admin/tiktok/login", {
    method: "POST",
    headers: { origin: "https://attacker.example" },
  });
  assert.equal(isSameOriginRequest(request, "https://valentshop.netlify.app"), true);
  assert.equal(isSameOriginRequest(otherOrigin, "https://valentshop.netlify.app"), false);
});
