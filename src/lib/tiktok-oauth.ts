import "server-only";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { isValidTikTokEncryptionKey } from "./tiktok-auth-store.ts";
import type { TikTokAuthorization, AuthorizationTransaction, TikTokOAuthEnvironment } from "@/lib/tiktok-auth-store";

export const TIKTOK_OAUTH_STATE_COOKIE = "__Host-valent-tiktok-oauth-state";
export const TIKTOK_OAUTH_STATE_TTL_SECONDS = 5 * 60;
export const TIKTOK_OAUTH_STATE_TTL_MS = TIKTOK_OAUTH_STATE_TTL_SECONDS * 1_000;
export const TIKTOK_REQUIRED_SCOPES = ["user.info.basic", "video.list"] as const;
export const TIKTOK_AUTHORIZE_ENDPOINT = "https://www.tiktok.com/v2/auth/authorize/";
export const TIKTOK_TOKEN_ENDPOINT = "https://open.tiktokapis.com/v2/oauth/token/";
const CALLBACK_PATH = "/api/tiktok/oauth/callback";
const TOKEN_REQUEST_TIMEOUT_MS = 8_000;

export type TikTokOAuthConfig = {
  clientKey: string;
  clientSecret: string;
  redirectUri: string;
};

export type OAuthEnvironment = TikTokOAuthEnvironment;

export type OAuthStateConsumer = {
  withLock<T>(operation: (transaction: Pick<AuthorizationTransaction, "consumeOAuthState">) => Promise<T>): Promise<T>;
};

type OAuthAuthorizationRepository = {
  withLock<T>(operation: (transaction: AuthorizationTransaction) => Promise<T>): Promise<T>;
};

export function parseTikTokOAuthConfig(input: {
  clientKey: string | undefined;
  clientSecret: string | undefined;
  redirectUri: string | undefined;
  allowedOrigin: string;
}): TikTokOAuthConfig | null {
  const { clientKey, clientSecret, redirectUri, allowedOrigin } = input;
  if (
    !clientKey || clientKey.trim() !== clientKey || clientKey.length > 512 ||
    !clientSecret || clientSecret.length > 4_096 || !redirectUri
  ) return null;

  try {
    const parsed = new URL(redirectUri);
    if (
      parsed.protocol !== "https:" || parsed.origin !== allowedOrigin ||
      parsed.pathname !== CALLBACK_PATH || parsed.search || parsed.hash ||
      parsed.username || parsed.password || parsed.href !== redirectUri
    ) return null;
    return { clientKey, clientSecret, redirectUri };
  } catch {
    return null;
  }
}

export function getTikTokOAuthConfig(allowedOrigin: string, environment: OAuthEnvironment = "production"): TikTokOAuthConfig | null {
  return getTikTokOAuthConfigFromEnvironment(process.env, allowedOrigin, environment);
}

export function getTikTokOAuthConfigFromEnvironment(
  variables: Record<string, string | undefined>,
  allowedOrigin: string,
  environment: OAuthEnvironment = "production",
): TikTokOAuthConfig | null {
  const sandbox = environment === "sandbox";
  const sandboxEncryptionKey = variables.TIKTOK_SANDBOX_TOKEN_ENCRYPTION_KEY;
  if (sandbox && !isValidTikTokEncryptionKey(sandboxEncryptionKey)) {
    return null;
  }
  return parseTikTokOAuthConfig({
    clientKey: variables[sandbox ? "TIKTOK_SANDBOX_CLIENT_KEY" : "TIKTOK_CLIENT_KEY"],
    clientSecret: variables[sandbox ? "TIKTOK_SANDBOX_CLIENT_SECRET" : "TIKTOK_CLIENT_SECRET"],
    redirectUri: variables[sandbox ? "TIKTOK_SANDBOX_REDIRECT_URI" : "TIKTOK_REDIRECT_URI"],
    allowedOrigin,
  });
}

export function createTikTokOAuthState(): string {
  return randomBytes(32).toString("base64url");
}

export function hashTikTokOAuthState(state: string): string {
  if (!/^[A-Za-z0-9_-]{43}$/.test(state)) throw new Error("Invalid OAuth state.");
  return createHash("sha256").update(state, "utf8").digest("hex");
}

export function matchesTikTokOAuthState(received: unknown, cookieState: string | undefined): received is string {
  if (
    typeof received !== "string" || !cookieState ||
    !/^[A-Za-z0-9_-]{43}$/.test(received) ||
    !/^[A-Za-z0-9_-]{43}$/.test(cookieState)
  ) return false;
  return timingSafeEqual(
    createHash("sha256").update(received, "utf8").digest(),
    createHash("sha256").update(cookieState, "utf8").digest(),
  );
}

export function buildTikTokAuthorizationUrl(config: TikTokOAuthConfig, state: string): string {
  const url = new URL(TIKTOK_AUTHORIZE_ENDPOINT);
  url.searchParams.set("client_key", config.clientKey);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", TIKTOK_REQUIRED_SCOPES.join(","));
  url.searchParams.set("redirect_uri", config.redirectUri);
  url.searchParams.set("state", state);
  return url.toString();
}

function oneParameter(params: URLSearchParams, name: string): string | null {
  const values = params.getAll(name);
  return values.length === 1 && values[0].length > 0 ? values[0] : null;
}

function parseScopes(value: string): string[] {
  return [...new Set(value.split(",").map((scope) => scope.trim()).filter(Boolean))];
}

function hasRequiredScopes(scopes: string[]): boolean {
  return TIKTOK_REQUIRED_SCOPES.every((required) => scopes.includes(required));
}

async function readLimitedResponse(response: Response, limit: number): Promise<string | null> {
  const declaredLength = response.headers.get("content-length");
  if (declaredLength && Number(declaredLength) > limit) return null;
  if (!response.body) return null;

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

function parseTokenResponse(value: unknown, now: number): TikTokAuthorization | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const data = value as Record<string, unknown>;
  const accessToken = data.access_token;
  const refreshToken = data.refresh_token;
  const openId = data.open_id;
  const tokenType = data.token_type;
  const tokenScopes = data.scope;
  const accessExpiresIn = data.expires_in;
  const refreshExpiresIn = data.refresh_expires_in;

  if (
    typeof accessToken !== "string" || !accessToken || accessToken.length > 8_192 ||
    typeof refreshToken !== "string" || !refreshToken || refreshToken.length > 8_192 ||
    typeof openId !== "string" || !openId || openId.length > 512 ||
    tokenType !== "Bearer" || typeof tokenScopes !== "string" ||
    !Number.isSafeInteger(accessExpiresIn) || (accessExpiresIn as number) <= 0 ||
    !Number.isSafeInteger(refreshExpiresIn) || (refreshExpiresIn as number) <= 0
  ) return null;

  const scopes = parseScopes(tokenScopes);
  const nowSeconds = Math.floor(now / 1_000);
  const accessTokenExpiresAt = nowSeconds + (accessExpiresIn as number);
  const refreshTokenExpiresAt = nowSeconds + (refreshExpiresIn as number);
  if (
    !hasRequiredScopes(scopes) || !Number.isSafeInteger(accessTokenExpiresAt) ||
    !Number.isSafeInteger(refreshTokenExpiresAt)
  ) return null;

  return {
    accessToken,
    refreshToken,
    accessTokenExpiresAt,
    refreshTokenExpiresAt,
    openId,
    scopes,
  };
}

export async function completeTikTokOAuthCallback(options: {
  params: URLSearchParams;
  cookieState: string | undefined;
  config?: TikTokOAuthConfig;
  repository?: OAuthAuthorizationRepository;
  stateRepository?: OAuthStateConsumer;
  getConfig?: (environment: OAuthEnvironment) => TikTokOAuthConfig | null;
  getRepository?: (environment: OAuthEnvironment) => OAuthAuthorizationRepository;
  onEnvironment?: (environment: OAuthEnvironment) => void;
  onError?: (stage: string, error: unknown) => void;
  fetchImplementation?: typeof fetch;
  now?: () => number;
}): Promise<boolean> {
  const state = oneParameter(options.params, "state");
  if (!matchesTikTokOAuthState(state, options.cookieState)) return false;

  let stage = "state_consumption";
  try {
    const stateRepository = options.stateRepository ?? options.repository;
    if (!stateRepository) return false;
    const environment = await stateRepository.withLock((transaction) =>
      transaction.consumeOAuthState(hashTikTokOAuthState(state)),
    );
    if (!environment) return false;
    options.onEnvironment?.(environment);

    // A user denial and all other provider errors consume the state too.
    if (options.params.has("error") || options.params.has("error_description")) return false;

    const code = oneParameter(options.params, "code");
    const callbackScope = oneParameter(options.params, "scopes");
    if (!code || code.length > 4_096 || !callbackScope || !hasRequiredScopes(parseScopes(callbackScope))) {
      return false;
    }

    stage = "environment_configuration";
    const config = options.getConfig ? options.getConfig(environment) : options.config;
    if (!config) return false;
    stage = "token_repository_initialization";
    const repository = options.getRepository ? options.getRepository(environment) : options.repository;
    if (!repository) return false;
    stage = "token_exchange";
    const body = new URLSearchParams({
      client_key: config.clientKey,
      client_secret: config.clientSecret,
      code,
      grant_type: "authorization_code",
      redirect_uri: config.redirectUri,
    });
    const fetchImplementation = options.fetchImplementation ?? globalThis.fetch;
    const response = await fetchImplementation(TIKTOK_TOKEN_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
        "Cache-Control": "no-store",
      },
      body: body.toString(),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) return false;

    const responseText = await readLimitedResponse(response, 64 * 1_024);
    if (responseText === null) return false;
    stage = "token_response_validation";
    let tokenPayload: unknown;
    try {
      tokenPayload = JSON.parse(responseText);
    } catch {
      return false;
    }

    const authorization = parseTokenResponse(tokenPayload, (options.now ?? Date.now)());
    if (!authorization) return false;

    stage = "authorization_save";
    await repository.withLock((transaction) => transaction.save(authorization));
    return true;
  } catch (error) {
    options.onError?.(stage, error);
    return false;
  }
}
