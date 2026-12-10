import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import {
  buildTikTokAuthorizationUrl,
  completeTikTokOAuthCallback,
  createTikTokOAuthState,
  hashTikTokOAuthState,
  getTikTokOAuthConfigFromEnvironment,
  matchesTikTokOAuthState,
  parseTikTokOAuthConfig,
  TIKTOK_REQUIRED_SCOPES,
} from "./tiktok-oauth.ts";
import { createTikTokAuthorizationRepository } from "./tiktok-auth-store.ts";

class MemoryBlobStore {
  value = null;
  sequence = 0;

  async getWithMetadata() {
    return this.value ? { data: structuredClone(this.value.data), etag: this.value.etag } : null;
  }

  async setJSON(_key, data, conditions) {
    if (conditions?.onlyIfNew && this.value) return { modified: false };
    if (conditions?.onlyIfMatch && conditions.onlyIfMatch !== this.value?.etag) return { modified: false };
    const etag = `oauth-etag-${++this.sequence}`;
    this.value = { data: structuredClone(data), etag };
    return { modified: true, etag };
  }

  raw() { return structuredClone(this.value?.data ?? null); }
}

const encryptionKey = randomBytes(32).toString("base64url");
const config = {
  clientKey: "public-client-key",
  clientSecret: "test-client-secret-only",
  redirectUri: "https://valentshop.netlify.app/api/tiktok/oauth/callback",
};
const clock = 1_900_000_000_000;

function createRepository(now = () => clock, key = encryptionKey) {
  const store = new MemoryBlobStore();
  const repository = createTikTokAuthorizationRepository({ store, encryptionKey: key, now });
  return { repository, store };
}

function validPayload(overrides = {}) {
  return {
    access_token: "new-access-token",
    refresh_token: "new-refresh-token",
    expires_in: 7_200,
    refresh_expires_in: 15_552_000,
    open_id: "test-open-id",
    scope: TIKTOK_REQUIRED_SCOPES.join(","),
    token_type: "Bearer",
    ...overrides,
  };
}

async function registerState(repository, state, now = clock) {
  await repository.withLock((transaction) => transaction.registerOAuthState(
    hashTikTokOAuthState(state), now + 5 * 60_000, "production",
  ));
}

function callbackParams(state, extra = {}) {
  return new URLSearchParams({ state, code: "authorization-code", scopes: TIKTOK_REQUIRED_SCOPES.join(","), ...extra });
}

test("generates a high entropy state and validates exact cookie match", () => {
  const state = createTikTokOAuthState();
  assert.match(state, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(matchesTikTokOAuthState(state, state), true);
  assert.equal(matchesTikTokOAuthState(`${state}x`, state), false);
  assert.equal(matchesTikTokOAuthState(state, undefined), false);
  assert.equal(matchesTikTokOAuthState([state], state), false);
});

test("validates OAuth configuration and builds the official authorization URL", () => {
  assert.equal(parseTikTokOAuthConfig({
    clientKey: config.clientKey,
    clientSecret: config.clientSecret,
    redirectUri: config.redirectUri,
    allowedOrigin: "https://valentshop.netlify.app",
  })?.redirectUri, config.redirectUri);
  assert.equal(parseTikTokOAuthConfig({
    ...config,
    allowedOrigin: "https://valentshop.netlify.app",
    redirectUri: "https://attacker.example/api/tiktok/oauth/callback",
  }), null);

  const url = new URL(buildTikTokAuthorizationUrl(config, "state-value"));
  assert.equal(url.origin + url.pathname, "https://www.tiktok.com/v2/auth/authorize/");
  assert.equal(url.searchParams.get("client_key"), config.clientKey);
  assert.equal(url.searchParams.get("scope"), TIKTOK_REQUIRED_SCOPES.join(","));
  assert.equal(url.searchParams.get("state"), "state-value");
  assert.equal(url.searchParams.has("client_secret"), false);
});

test("missing Sandbox variables fail closed without falling back to Production", () => {
  const variables = {
    TIKTOK_CLIENT_KEY: "production-client-key",
    TIKTOK_CLIENT_SECRET: "production-test-secret",
    TIKTOK_REDIRECT_URI: config.redirectUri,
    TIKTOK_TOKEN_ENCRYPTION_KEY: randomBytes(32).toString("base64url"),
    TIKTOK_SANDBOX_CLIENT_KEY: "sandbox-client-key",
    TIKTOK_SANDBOX_CLIENT_SECRET: "sandbox-test-secret",
    TIKTOK_SANDBOX_REDIRECT_URI: config.redirectUri,
    TIKTOK_SANDBOX_TOKEN_ENCRYPTION_KEY: randomBytes(32).toString("base64url"),
  };
  for (const name of [
    "TIKTOK_SANDBOX_CLIENT_KEY",
    "TIKTOK_SANDBOX_CLIENT_SECRET",
    "TIKTOK_SANDBOX_REDIRECT_URI",
    "TIKTOK_SANDBOX_TOKEN_ENCRYPTION_KEY",
  ]) {
    const incomplete = { ...variables };
    delete incomplete[name];
    assert.equal(
      getTikTokOAuthConfigFromEnvironment(incomplete, "https://valentshop.netlify.app", "sandbox"),
      null,
      `${name} must be required for Sandbox`,
    );
  }
  assert.equal(getTikTokOAuthConfigFromEnvironment({
    ...variables,
    TIKTOK_SANDBOX_TOKEN_ENCRYPTION_KEY: "malformed",
  }, "https://valentshop.netlify.app", "sandbox"), null);
  assert.equal(
    getTikTokOAuthConfigFromEnvironment({
      TIKTOK_CLIENT_KEY: variables.TIKTOK_CLIENT_KEY,
      TIKTOK_CLIENT_SECRET: variables.TIKTOK_CLIENT_SECRET,
      TIKTOK_REDIRECT_URI: variables.TIKTOK_REDIRECT_URI,
    }, "https://valentshop.netlify.app", "sandbox"),
    null,
  );
  assert.equal(
    getTikTokOAuthConfigFromEnvironment(variables, "https://valentshop.netlify.app", "production")?.clientKey,
    "production-client-key",
  );
  assert.equal(getTikTokOAuthConfigFromEnvironment({
    ...variables,
    TIKTOK_SANDBOX_TOKEN_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
  }, "https://valentshop.netlify.app", "sandbox")?.clientKey, "sandbox-client-key");
});

test("rejects invalid, expired, and replayed state before contacting TikTok", async () => {
  let now = clock;
  const { repository } = createRepository(() => now);
  const state = createTikTokOAuthState();
  let fetchCalls = 0;
  const options = {
    params: callbackParams(state), cookieState: state, config, repository,
    now: () => now,
    fetchImplementation: async () => { fetchCalls += 1; return Response.json(validPayload()); },
  };

  assert.equal(await completeTikTokOAuthCallback({ ...options, cookieState: "wrong-state" }), false);
  await registerState(repository, state, now);
  now += 5 * 60_000 + 1;
  assert.equal(await completeTikTokOAuthCallback(options), false);
  assert.equal(fetchCalls, 0);

  now = clock;
  const replayState = createTikTokOAuthState();
  await registerState(repository, replayState, now);
  const replayOptions = { ...options, params: callbackParams(replayState), cookieState: replayState };
  assert.equal(await completeTikTokOAuthCallback(replayOptions), true);
  assert.equal(await completeTikTokOAuthCallback(replayOptions), false);
  assert.equal(fetchCalls, 1);
});

test("provider denial consumes state and never exchanges a code", async () => {
  const { repository } = createRepository();
  const state = createTikTokOAuthState();
  await registerState(repository, state);
  let fetchCalls = 0;
  const params = new URLSearchParams({ state, error: "access_denied", error_description: "private-provider-detail" });
  const result = await completeTikTokOAuthCallback({
    params, cookieState: state, config, repository,
    fetchImplementation: async () => { fetchCalls += 1; return Response.json({}); },
  });
  assert.equal(result, false);
  assert.equal(fetchCalls, 0);
  assert.equal(await repository.withLock((transaction) => transaction.consumeOAuthState(hashTikTokOAuthState(state))), null);
});

test("concurrent callbacks can consume a state only once", async () => {
  const { repository } = createRepository();
  const state = createTikTokOAuthState();
  await registerState(repository, state);
  let fetchCalls = 0;
  const options = {
    params: callbackParams(state), cookieState: state, config, repository,
    fetchImplementation: async () => {
      fetchCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return Response.json(validPayload());
    },
  };

  const results = await Promise.all([
    completeTikTokOAuthCallback(options),
    completeTikTokOAuthCallback(options),
  ]);
  assert.deepEqual(results.sort(), [false, true]);
  assert.equal(fetchCalls, 1);
});

test("exchange failure, invalid token response, or insufficient scopes preserve existing authorization", async () => {
  const { repository, store } = createRepository();
  const previous = {
    accessToken: "old-access-token",
    refreshToken: "old-refresh-token",
    accessTokenExpiresAt: 1_900_007_200,
    refreshTokenExpiresAt: 2_055_200_000,
    openId: "old-open-id",
    scopes: [...TIKTOK_REQUIRED_SCOPES],
  };
  await repository.withLock((transaction) => transaction.save(previous));
  const cases = [
    { label: "network failure", fetch: async () => { throw new Error("sensitive network detail"); } },
    { label: "HTTP failure", fetch: async () => new Response("private body", { status: 500 }) },
    { label: "invalid JSON", fetch: async () => new Response("not-json", { status: 200 }) },
    { label: "oversized response", fetch: async () => new Response("x".repeat(70 * 1_024), { status: 200 }) },
    { label: "invalid response", fetch: async () => Response.json(validPayload({ access_token: "" })) },
    { label: "insufficient token scopes", fetch: async () => Response.json(validPayload({ scope: "user.info.basic" })) },
  ];

  for (const scenario of cases) {
    const state = createTikTokOAuthState();
    await registerState(repository, state);
    assert.equal(await completeTikTokOAuthCallback({
      params: callbackParams(state), cookieState: state, config, repository,
      fetchImplementation: scenario.fetch,
    }), false, scenario.label);
    assert.deepEqual(await repository.read(), previous, scenario.label);
  }

  const missingCallbackScopeState = createTikTokOAuthState();
  await registerState(repository, missingCallbackScopeState);
  assert.equal(await completeTikTokOAuthCallback({
    params: callbackParams(missingCallbackScopeState, { scopes: "user.info.basic" }),
    cookieState: missingCallbackScopeState, config, repository,
    fetchImplementation: async () => { throw new Error("must not fetch"); },
  }), false);
  assert.deepEqual(await repository.read(), previous);
  assert.equal(JSON.stringify(store.raw()).includes(previous.accessToken), false);
  assert.equal(JSON.stringify(store.raw()).includes(previous.refreshToken), false);
});

test("valid callback exchanges server-side and stores only encrypted token data", async () => {
  const { repository, store } = createRepository();
  const state = createTikTokOAuthState();
  await registerState(repository, state);
  let requestBody;
  let requestOptions;
  const result = await completeTikTokOAuthCallback({
    params: callbackParams(state), cookieState: state, config, repository,
    now: () => clock,
    fetchImplementation: async (url, options) => {
      assert.equal(url, "https://open.tiktokapis.com/v2/oauth/token/");
      requestBody = new URLSearchParams(options.body);
      requestOptions = options;
      return Response.json(validPayload());
    },
  });

  assert.equal(result, true);
  assert.equal(requestOptions.method, "POST");
  assert.equal(requestBody.get("client_key"), config.clientKey);
  assert.equal(requestBody.get("client_secret"), config.clientSecret);
  assert.equal(requestBody.get("grant_type"), "authorization_code");
  assert.equal(requestBody.get("redirect_uri"), config.redirectUri);
  assert.equal(requestOptions.headers["Content-Type"], "application/x-www-form-urlencoded");
  const raw = JSON.stringify(store.raw());
  assert.equal(raw.includes("new-access-token"), false);
  assert.equal(raw.includes("new-refresh-token"), false);
  assert.deepEqual((await repository.read())?.scopes, [...TIKTOK_REQUIRED_SCOPES]);
});

test("callback follows the server-registered environment and isolates both authorization stores", async () => {
  const production = createRepository(() => clock, randomBytes(32).toString("hex"));
  const sandbox = createRepository(() => clock, randomBytes(32).toString("base64url"));
  const productionBefore = {
    accessToken: "production-access",
    refreshToken: "production-refresh",
    accessTokenExpiresAt: clock + 60_000,
    refreshTokenExpiresAt: clock + 120_000,
    openId: "production-open-id",
    scopes: [...TIKTOK_REQUIRED_SCOPES],
  };
  await production.repository.withLock((transaction) => transaction.save(productionBefore));

  const sandboxState = createTikTokOAuthState();
  await production.repository.withLock((transaction) => transaction.registerOAuthState(
    hashTikTokOAuthState(sandboxState), clock + 5 * 60_000, "sandbox",
  ));
  let exchangedClientKey;
  const sandboxResult = await completeTikTokOAuthCallback({
    params: callbackParams(sandboxState), cookieState: sandboxState,
    stateRepository: production.repository,
    getConfig: (environment) => {
      assert.equal(environment, "sandbox");
      return { ...config, clientKey: "sandbox-client-key", clientSecret: "sandbox-test-secret" };
    },
    getRepository: (environment) => {
      assert.equal(environment, "sandbox");
      return sandbox.repository;
    },
    now: () => clock,
    fetchImplementation: async (_url, options) => {
      exchangedClientKey = new URLSearchParams(options.body).get("client_key");
      return Response.json(validPayload({ access_token: "sandbox-access", refresh_token: "sandbox-refresh" }));
    },
  });
  assert.equal(sandboxResult, true);
  assert.equal(exchangedClientKey, "sandbox-client-key");
  assert.deepEqual(await production.repository.read(), productionBefore);
  assert.equal((await sandbox.repository.read())?.accessToken, "sandbox-access");

  const productionState = createTikTokOAuthState();
  await production.repository.withLock((transaction) => transaction.registerOAuthState(
    hashTikTokOAuthState(productionState), clock + 5 * 60_000, "production",
  ));
  const productionResult = await completeTikTokOAuthCallback({
    params: callbackParams(productionState), cookieState: productionState,
    stateRepository: production.repository,
    getConfig: (environment) => {
      assert.equal(environment, "production");
      return config;
    },
    getRepository: (environment) => environment === "production" ? production.repository : sandbox.repository,
    now: () => clock,
    fetchImplementation: async () => Response.json(validPayload({ access_token: "production-new-access" })),
  });
  assert.equal(productionResult, true);
  assert.equal((await production.repository.read())?.accessToken, "production-new-access");
  assert.equal((await sandbox.repository.read())?.accessToken, "sandbox-access");
});

test("a failed Sandbox flow leaves Production authorization intact", async () => {
  const production = createRepository();
  const sandbox = createRepository();
  const previous = {
    accessToken: "production-access",
    refreshToken: "production-refresh",
    accessTokenExpiresAt: clock + 60_000,
    refreshTokenExpiresAt: clock + 120_000,
    openId: "production-open-id",
    scopes: [...TIKTOK_REQUIRED_SCOPES],
  };
  await production.repository.withLock((transaction) => transaction.save(previous));
  const state = createTikTokOAuthState();
  await production.repository.withLock((transaction) => transaction.registerOAuthState(
    hashTikTokOAuthState(state), clock + 5 * 60_000, "sandbox",
  ));
  const result = await completeTikTokOAuthCallback({
    params: callbackParams(state), cookieState: state,
    stateRepository: production.repository,
    getConfig: (environment) => environment === "sandbox" ? null : config,
    getRepository: (environment) => environment === "sandbox" ? sandbox.repository : production.repository,
    fetchImplementation: async () => { throw new Error("must not fetch without Sandbox configuration"); },
  });
  assert.equal(result, false);
  assert.deepEqual(await production.repository.read(), previous);
  assert.equal(await sandbox.repository.read(), null);
});
