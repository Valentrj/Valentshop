import { TikTokAuthStoreError } from "@/lib/tiktok-auth-store";

const AUTH_STORE_ERROR_CODES = new Set([
  "MISSING_ENCRYPTION_KEY",
  "INVALID_ENCRYPTION_KEY",
  "INVALID_AUTHORIZATION",
  "CORRUPT_AUTHORIZATION_STORE",
  "AUTHORIZATION_STORE_UNAVAILABLE",
  "AUTHORIZATION_STORE_TIMEOUT",
  "AUTHORIZATION_UPDATE_FAILED",
  "AUTHORIZATION_LOCK_TIMEOUT",
  "AUTHORIZATION_LOCK_LOST",
  "INVALID_OAUTH_STATE",
  "OAUTH_STATE_CAPACITY",
]);

type FallbackCode = "CONFIGURATION_INVALID" | "INTERNAL_ERROR";

export function logTikTokOAuthFailure(
  stage: string,
  error?: unknown,
  fallbackCode: FallbackCode = "INTERNAL_ERROR",
): void {
  const code = error instanceof TikTokAuthStoreError && AUTH_STORE_ERROR_CODES.has(error.code)
    ? error.code
    : fallbackCode;
  console.error({ stage, code });
}
