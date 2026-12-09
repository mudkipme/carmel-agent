import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { OidcLoginErrorCode } from "@carmel-agent/shared";
import { type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { AuthorizationResponseError } from "openid-client";
import { createRouter, mount } from "../openapi/routes.ts";
import { BootstrapPayloadSchema, OidcExchangeRequestSchema } from "../openapi/schemas.ts";
import { createAuthSession } from "../auth.ts";
import { HttpError } from "../errors.ts";
import { OidcLoginError, readOidcProfile, resolveOidcUser } from "../oidc/accounts.ts";
import * as oidc from "../oidc/client.ts";
import { readOidcConfig } from "../oidc/config.ts";
import { readBootstrapPayload } from "../services/bootstrap.ts";

const flowCookieName = "carmel_oidc";
const flowCookiePath = "/api/auth/oidc";
const flowTtlMs = 10 * 60 * 1000;
const nativeCallbackUrl = "carmel-agent://auth/callback";
const codeChallengePattern = /^[A-Za-z0-9_-]{43,128}$/;
const maxPendingFlows = 1000;

const pendingFlows = createTtlStore<oidc.PendingOidcLogin & { nativeChallenge?: string }>(
  flowTtlMs,
);
const pendingNativeCodes = createTtlStore<{ userId: string; codeChallenge: string }>(2 * 60 * 1000);

export function createOidcAuthRoutes() {
  const route = createRouter();
  const on = mount(route, "Auth");

  on(
    "GET /login startOidcLogin",
    {
      security: [],
      description:
        "Browser navigation only. Redirects to the configured OpenID Connect provider and sets a short-lived flow cookie. Pass code_challenge for a native app callback handoff.",
      q: ["code_challenge"],
      errors: [400, 404],
      responses: { 302: { description: "Redirect to the provider" } },
    },
    async (c) => {
      const config = requireOidcConfig();
      const codeChallenge = c.req.query("code_challenge");
      if (codeChallenge !== undefined && !codeChallengePattern.test(codeChallenge))
        throw new HttpError("Invalid code challenge.", 400);
      let authorization: Awaited<ReturnType<typeof oidc.buildOidcAuthorizationUrl>>;
      try {
        authorization = await oidc.buildOidcAuthorizationUrl(config);
      } catch (err) {
        console.error(`OIDC: could not start sign-in with ${config.providerName}:`, err);
        return redirectWithError(c, "failed", !!codeChallenge);
      }
      const flowId = randomBytes(32).toString("base64url");
      pendingFlows.put(flowId, { ...authorization.login, nativeChallenge: codeChallenge });
      setCookie(c, flowCookieName, flowId, {
        httpOnly: true,
        sameSite: "Lax",
        secure: process.env.NODE_ENV === "production",
        path: flowCookiePath,
        maxAge: Math.floor(flowTtlMs / 1000),
      });
      return c.redirect(authorization.url.href, 302);
    },
  );

  on(
    "GET /callback completeOidcLogin",
    {
      security: [],
      description:
        "Provider redirect target. Signs the browser in and redirects to /, or redirects to the native app with a single-use exchange code.",
      q: ["code", "state"],
      errors: [404],
      responses: { 302: { description: "Redirect into the app" } },
    },
    async (c) => {
      const config = requireOidcConfig();
      const flowId = getCookie(c, flowCookieName);
      deleteCookie(c, flowCookieName, { path: flowCookiePath });
      const login = flowId ? pendingFlows.take(flowId) : undefined;
      if (!login) return redirectWithError(c, "expired", false);
      const native = !!login.nativeChallenge;
      try {
        const claims = await oidc.completeOidcLogin(config, new URL(c.req.url).search, login);
        const profile = readOidcProfile(config, await oidc.discoveredIssuer(config), claims);
        const user = resolveOidcUser(config, profile);
        if (login.nativeChallenge) {
          const code = randomBytes(32).toString("base64url");
          pendingNativeCodes.put(code, { userId: user.id, codeChallenge: login.nativeChallenge });
          return c.redirect(`${nativeCallbackUrl}?code=${encodeURIComponent(code)}`, 302);
        }
        await createAuthSession(c, user.id);
        return c.redirect("/", 302);
      } catch (err) {
        if (err instanceof OidcLoginError) {
          console.warn(`OIDC: refused sign-in: ${err.message}`);
          return redirectWithError(c, err.code, native);
        }
        if (err instanceof AuthorizationResponseError) {
          console.warn(
            `OIDC: ${config.providerName} returned ${err.error}: ${err.error_description ?? ""}`,
          );
          return redirectWithError(c, err.error === "access_denied" ? "denied" : "failed", native);
        }
        console.error(`OIDC: sign-in with ${config.providerName} failed:`, err);
        return redirectWithError(c, "failed", native);
      }
    },
  );

  on(
    "POST /exchange exchangeOidcCode",
    {
      security: [],
      description:
        "Exchange a single-use native OIDC callback code and PKCE verifier for a session cookie.",
      body: OidcExchangeRequestSchema,
      ok: [BootstrapPayloadSchema, "Signed-in bootstrap"],
      errors: [400, 401, 404],
    },
    async (c) => {
      requireOidcConfig();
      const { code, codeVerifier } = c.req.valid("json");
      const pending = pendingNativeCodes.take(code);
      if (!pending || !matchesCodeChallenge(codeVerifier, pending.codeChallenge))
        throw new HttpError("Sign-in code is invalid or expired. Please try again.", 401);
      await createAuthSession(c, pending.userId);
      return readBootstrapPayload(pending.userId);
    },
  );

  return route;
}

function requireOidcConfig() {
  const config = readOidcConfig();
  if (!config) throw new HttpError("Single sign-on is not configured.", 404);
  return config;
}

const redirectWithError = (c: Context, code: OidcLoginErrorCode, native: boolean) =>
  c.redirect(native ? `${nativeCallbackUrl}?auth_error=${code}` : `/?auth_error=${code}`, 302);

function createTtlStore<T>(ttlMs: number) {
  const map = new Map<string, T & { expiresAt: number }>();
  return {
    put(key: string, value: T, ts = Date.now()) {
      for (const [k, entry] of map) if (entry.expiresAt <= ts) map.delete(k);
      while (map.size >= maxPendingFlows) map.delete(map.keys().next().value!);
      map.set(key, { ...value, expiresAt: ts + ttlMs });
    },
    take(key: string, ts = Date.now()) {
      const entry = map.get(key);
      map.delete(key);
      return entry && entry.expiresAt > ts ? entry : undefined;
    },
  };
}

function matchesCodeChallenge(codeVerifier: string, expectedChallenge: string) {
  const actual = Buffer.from(createHash("sha256").update(codeVerifier).digest("base64url"));
  const expected = Buffer.from(expectedChallenge);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
