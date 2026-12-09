import * as oidc from "openid-client";
import type { OidcConfig } from "./config.ts";

export type OidcClaims = Record<string, unknown> & { sub: string };
export type PendingOidcLogin = { state: string; nonce: string; codeVerifier: string };

const TIMEOUT = 15;
let discovered: { key: string; configuration: Promise<oidc.Configuration> } | undefined;
let fetchOverride: oidc.CustomFetch | undefined;

export function setOidcFetchForTests(fetch: oidc.CustomFetch | undefined) {
  fetchOverride = fetch;
  discovered = undefined;
}

export const discoveredIssuer = async (config: OidcConfig) =>
  (await discover(config)).serverMetadata().issuer;

export async function buildOidcAuthorizationUrl(config: OidcConfig) {
  const configuration = await discover(config);
  const login: PendingOidcLogin = {
    state: oidc.randomState(),
    nonce: oidc.randomNonce(),
    codeVerifier: oidc.randomPKCECodeVerifier(),
  };
  const url = oidc.buildAuthorizationUrl(configuration, {
    redirect_uri: config.redirectUri,
    scope: config.scopes.join(" "),
    state: login.state,
    nonce: login.nonce,
    code_challenge: await oidc.calculatePKCECodeChallenge(login.codeVerifier),
    code_challenge_method: "S256",
  });
  return { url, login };
}

export async function completeOidcLogin(
  config: OidcConfig,
  callbackSearch: string,
  login: PendingOidcLogin,
) {
  const configuration = await discover(config);
  const currentUrl = new URL(config.redirectUri);
  currentUrl.search = callbackSearch;
  const tokens = await oidc.authorizationCodeGrant(configuration, currentUrl, {
    expectedState: login.state,
    expectedNonce: login.nonce,
    pkceCodeVerifier: login.codeVerifier,
    idTokenExpected: true,
  });
  const idClaims = tokens.claims();
  if (!idClaims) throw new Error("The provider did not return an ID token.");
  const userInfo =
    configuration.serverMetadata().userinfo_endpoint && tokens.access_token
      ? await oidc.fetchUserInfo(configuration, tokens.access_token, idClaims.sub)
      : {};
  return { ...userInfo, ...idClaims } as OidcClaims;
}

function discover(config: OidcConfig) {
  const key = JSON.stringify([config.issuer.href, config.clientId, config.clientSecret ?? null]);
  if (discovered?.key === key) return discovered.configuration;
  const configuration = discoverNow(config);
  const entry = { key, configuration };
  discovered = entry;
  configuration.catch(() => {
    if (discovered === entry) discovered = undefined;
  });
  return configuration;
}

async function discoverNow(config: OidcConfig) {
  const execute = config.issuer.protocol === "http:" ? [oidc.allowInsecureRequests] : [];
  const server = (
    await oidc.discovery(config.issuer, config.clientId, undefined, oidc.None(), {
      execute,
      timeout: TIMEOUT,
      ...(fetchOverride ? { [oidc.customFetch]: fetchOverride } : {}),
    })
  ).serverMetadata();
  const auth = !config.clientSecret
    ? oidc.None()
    : server.token_endpoint_auth_methods_supported?.includes("client_secret_post")
      ? oidc.ClientSecretPost(config.clientSecret)
      : oidc.ClientSecretBasic(config.clientSecret);
  const configuration = new oidc.Configuration(server, config.clientId, undefined, auth);
  configuration.timeout = TIMEOUT;
  if (fetchOverride) configuration[oidc.customFetch] = fetchOverride;
  for (const ext of execute) ext(configuration);
  return configuration;
}
