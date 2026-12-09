export type OidcMatchField = "username" | "email";
export type OidcConfig = {
  issuer: URL;
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
  providerName: string;
  scopes: string[];
  claims: { username: string; email: string; name: string; groups: string };
  matchBy: OidcMatchField[];
  requireVerifiedEmail: boolean;
  autoCreate: boolean;
  allowedGroups: string[];
  adminGroups: string[];
};
type Env = Record<string, string | undefined>;
export class OidcConfigError extends Error {}

const TRUTHY = new Set(["1", "true", "yes", "on"]);
const FALSY = new Set(["0", "false", "no", "off"]);
const val = (raw: string | undefined) => raw?.trim() || undefined;
const list = (raw: string | undefined, sep: RegExp = /,/) =>
  (raw ?? "")
    .split(sep)
    .map((s) => s.trim())
    .filter(Boolean);

function requireEnv(env: Env, key: string, detail = "") {
  const value = val(env[key]);
  if (!value)
    throw new OidcConfigError(`${key} is required when CARMEL_OIDC_ISSUER is set${detail}.`);
  return value;
}

function parseBool(name: string, raw: string | undefined, fallback: boolean) {
  const n = raw?.trim().toLowerCase();
  if (!n) return fallback;
  if (TRUTHY.has(n)) return true;
  if (FALSY.has(n)) return false;
  throw new OidcConfigError(`${name} must be true or false; got "${raw}".`);
}

function parseHttpUrl(name: string, raw: string) {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new OidcConfigError(`${name} must be an absolute URL; got "${raw}".`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:")
    throw new OidcConfigError(`${name} must be an http(s) URL; got "${raw}".`);
  return url;
}

function parseMatchBy(raw: string | undefined): OidcMatchField[] {
  const fields = list(raw).map((s) => s.toLowerCase());
  if (!fields.length) return ["email", "username"];
  if (fields.length === 1 && fields[0] === "none") return [];
  const invalid = fields.find((f) => f !== "username" && f !== "email");
  if (invalid)
    throw new OidcConfigError(
      `CARMEL_OIDC_MATCH_BY accepts "username", "email", or "none"; got "${invalid}".`,
    );
  return [...new Set(fields as OidcMatchField[])];
}

export function readOidcConfig(env: Env = process.env): OidcConfig | undefined {
  const issuer = val(env.CARMEL_OIDC_ISSUER);
  if (!issuer) return undefined;
  const clientId = requireEnv(env, "CARMEL_OIDC_CLIENT_ID");
  const publicUrl = requireEnv(
    env,
    "CARMEL_PUBLIC_URL",
    "; it builds the redirect URI registered with the provider",
  );
  const allowedGroups = list(env.CARMEL_OIDC_ALLOWED_GROUPS);
  const adminGroups = list(env.CARMEL_OIDC_ADMIN_GROUPS);
  const scopes =
    env.CARMEL_OIDC_SCOPES === undefined
      ? [
          "openid",
          "profile",
          "email",
          ...(allowedGroups.length || adminGroups.length ? ["groups"] : []),
        ]
      : list(env.CARMEL_OIDC_SCOPES, /[\s,]+/);
  if (!scopes.includes("openid"))
    throw new OidcConfigError("CARMEL_OIDC_SCOPES must include openid.");
  const base = parseHttpUrl("CARMEL_PUBLIC_URL", publicUrl);
  if (!base.pathname.endsWith("/")) base.pathname += "/";
  return {
    issuer: parseHttpUrl("CARMEL_OIDC_ISSUER", issuer),
    clientId,
    clientSecret: val(env.CARMEL_OIDC_CLIENT_SECRET),
    redirectUri: new URL("api/auth/oidc/callback", base).toString(),
    providerName: val(env.CARMEL_OIDC_PROVIDER_NAME) ?? "SSO",
    scopes,
    claims: {
      username: val(env.CARMEL_OIDC_USERNAME_CLAIM) ?? "preferred_username",
      email: val(env.CARMEL_OIDC_EMAIL_CLAIM) ?? "email",
      name: val(env.CARMEL_OIDC_NAME_CLAIM) ?? "name",
      groups: val(env.CARMEL_OIDC_GROUPS_CLAIM) ?? "groups",
    },
    matchBy: parseMatchBy(env.CARMEL_OIDC_MATCH_BY),
    requireVerifiedEmail: parseBool(
      "CARMEL_OIDC_REQUIRE_VERIFIED_EMAIL",
      env.CARMEL_OIDC_REQUIRE_VERIFIED_EMAIL,
      true,
    ),
    autoCreate: parseBool("CARMEL_OIDC_AUTO_CREATE", env.CARMEL_OIDC_AUTO_CREATE, true),
    allowedGroups,
    adminGroups,
  };
}

export const isPasswordLoginEnabled = (env: Env = process.env) =>
  parseBool("CARMEL_PASSWORD_LOGIN", env.CARMEL_PASSWORD_LOGIN, true);

export function assertOidcConfig(env: Env = process.env) {
  const config = readOidcConfig(env);
  if (!config && !isPasswordLoginEnabled(env))
    throw new OidcConfigError(
      "CARMEL_PASSWORD_LOGIN=false requires OIDC to be configured, or nobody could sign in.",
    );
  return config;
}
