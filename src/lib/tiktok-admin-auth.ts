import "server-only";
import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

export const ADMIN_SESSION_COOKIE = "__Host-valent-admin";
export const ADMIN_CSRF_COOKIE = "__Host-valent-admin-csrf";
export const ADMIN_SESSION_MAX_AGE_SECONDS = 60 * 60;
export const ADMIN_CSRF_MAX_AGE_SECONDS = 10 * 60;

const SESSION_VERSION = 1;
const MIN_ADMIN_PASSWORD_LENGTH = 24;

type AdminSessionPayload = {
  version: number;
  issuedAt: number;
  expiresAt: number;
  nonce: string;
};

export type TikTokAdminConfig = {
  password: string;
  sessionKey: Buffer;
  allowedOrigin: string;
};

function parseSessionKey(value: string | undefined): Buffer | null {
  if (!value || !/^[A-Za-z0-9_-]{43}$/.test(value)) return null;
  const key = Buffer.from(value, "base64url");
  return key.byteLength === 32 ? key : null;
}

function parseAllowedOrigin(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const parsed = new URL(value);
    const localDevelopmentOrigin =
      process.env.NODE_ENV !== "production" &&
      (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1");
    if (parsed.origin !== value || (parsed.protocol !== "https:" && !localDevelopmentOrigin)) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

export function getTikTokAdminConfig(): TikTokAdminConfig | null {
  const password = process.env.TIKTOK_ADMIN_PASSWORD;
  const sessionKey = parseSessionKey(process.env.TIKTOK_ADMIN_SESSION_SECRET);
  const allowedOrigin = parseAllowedOrigin(process.env.TIKTOK_ADMIN_ALLOWED_ORIGIN);

  if (
    !password || password.length < MIN_ADMIN_PASSWORD_LENGTH ||
    !sessionKey || !allowedOrigin
  ) {
    return null;
  }

  return { password, sessionKey, allowedOrigin };
}

export function isTikTokAdminConfigured(): boolean {
  return getTikTokAdminConfig() !== null;
}

function fixedTimeTextEqual(left: string, right: string): boolean {
  const leftDigest = createHash("sha256").update(left, "utf8").digest();
  const rightDigest = createHash("sha256").update(right, "utf8").digest();
  return timingSafeEqual(leftDigest, rightDigest);
}

export function verifyAdminPassword(candidate: unknown, expected: string): boolean {
  if (typeof candidate !== "string" || candidate.length > 1024) return false;
  return fixedTimeTextEqual(candidate, expected);
}

export function createCsrfToken(): string {
  return randomBytes(32).toString("base64url");
}

export function verifyCsrfToken(submitted: unknown, cookieValue: string | undefined): boolean {
  if (
    typeof submitted !== "string" || !cookieValue ||
    !/^[A-Za-z0-9_-]{43}$/.test(submitted) ||
    !/^[A-Za-z0-9_-]{43}$/.test(cookieValue)
  ) {
    return false;
  }
  return fixedTimeTextEqual(submitted, cookieValue);
}

export function isSameOriginRequest(
  request: Request,
  allowedOrigin: string,
  allowFetchMetadataFallback = false,
): boolean {
  const origin = request.headers.get("origin");
  if (origin !== null) return origin === allowedOrigin;
  if (!allowFetchMetadataFallback || request.headers.get("sec-fetch-site") !== "same-origin") {
    return false;
  }

  const referer = request.headers.get("referer");
  if (!referer) return false;
  try {
    return new URL(referer).origin === allowedOrigin;
  } catch {
    return false;
  }
}

function sessionSignature(payload: string, key: Buffer): Buffer {
  return createHmac("sha256", key)
    .update("valent-admin-session-v1\0", "utf8")
    .update(payload, "utf8")
    .digest();
}

export function createAdminSessionToken(
  key: Buffer,
  now = Date.now(),
): string {
  const issuedAt = Math.floor(now / 1000);
  const payload: AdminSessionPayload = {
    version: SESSION_VERSION,
    issuedAt,
    expiresAt: issuedAt + ADMIN_SESSION_MAX_AGE_SECONDS,
    nonce: randomBytes(16).toString("base64url"),
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signature = sessionSignature(encoded, key).toString("base64url");
  return `${encoded}.${signature}`;
}

export function verifyAdminSessionToken(
  token: string | undefined,
  key: Buffer,
  now = Date.now(),
): boolean {
  if (!token || token.length > 512) return false;
  const parts = token.split(".");
  if (parts.length !== 2 || !/^[A-Za-z0-9_-]+$/.test(parts[0]) || !/^[A-Za-z0-9_-]{43}$/.test(parts[1])) {
    return false;
  }

  const suppliedSignature = Buffer.from(parts[1], "base64url");
  const expectedSignature = sessionSignature(parts[0], key);
  if (
    suppliedSignature.byteLength !== expectedSignature.byteLength ||
    !timingSafeEqual(suppliedSignature, expectedSignature)
  ) {
    return false;
  }

  try {
    const payload = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")) as Partial<AdminSessionPayload>;
    const nowSeconds = Math.floor(now / 1000);
    return payload.version === SESSION_VERSION &&
      Number.isSafeInteger(payload.issuedAt) &&
      Number.isSafeInteger(payload.expiresAt) &&
      typeof payload.nonce === "string" && /^[A-Za-z0-9_-]{22}$/.test(payload.nonce) &&
      (payload.issuedAt as number) <= nowSeconds &&
      (payload.expiresAt as number) > nowSeconds &&
      (payload.expiresAt as number) - (payload.issuedAt as number) <= ADMIN_SESSION_MAX_AGE_SECONDS;
  } catch {
    return false;
  }
}

export function hasAdminSessionCookie(request: Request, key: Buffer): boolean {
  const cookieHeader = request.headers.get("cookie") ?? "";
  const sessionCookie = cookieHeader.split(";").map((part) => part.trim())
    .find((part) => part.startsWith(`${ADMIN_SESSION_COOKIE}=`));
  return verifyAdminSessionToken(sessionCookie?.slice(ADMIN_SESSION_COOKIE.length + 1), key);
}

