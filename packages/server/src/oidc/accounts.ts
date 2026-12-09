import type { OidcLoginErrorCode, UserRole } from "@carmel-agent/shared";
import { and, eq, isNull, sql } from "drizzle-orm";
import { hasLoginCapableUser } from "../auth.ts";
import { db } from "../db/index.ts";
import { userIdentities, users } from "../db/schema.ts";
import { id, now } from "../db/seed.ts";
import { findAll, findOne, insertRow, updateRows } from "../services/db-helpers.ts";
import type { OidcClaims } from "./client.ts";
import type { OidcConfig } from "./config.ts";

export class OidcLoginError extends Error {
  constructor(
    readonly code: OidcLoginErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export type OidcProfile = {
  issuer: string;
  subject: string;
  username?: string;
  email?: string;
  emailVerified: boolean;
  name?: string;
  groups: string[];
};

type UserRow = typeof users.$inferSelect;

const stringClaim = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const groupsClaim = (v: unknown) =>
  typeof v === "string"
    ? v.split(/[\s,]+/).filter(Boolean)
    : Array.isArray(v)
      ? v.filter((i): i is string => typeof i === "string")
      : [];
const inAnyGroup = (p: OidcProfile, groups: string[]) => groups.some((g) => p.groups.includes(g));
const roleFromGroups = (c: OidcConfig, p: OidcProfile): UserRole | undefined =>
  c.adminGroups.length ? (inAnyGroup(p, c.adminGroups) ? "admin" : "user") : undefined;
const identityWhere = (p: Pick<OidcProfile, "issuer" | "subject">) =>
  and(eq(userIdentities.issuer, p.issuer), eq(userIdentities.subject, p.subject));
const usersByLower = (col: typeof users.username | typeof users.email, value: string) =>
  findAll(users, eq(sql`lower(${col})`, value.toLowerCase()));
const linkedToIssuer = (userId: string, issuer: string) =>
  Boolean(
    findOne(
      userIdentities,
      and(eq(userIdentities.userId, userId), eq(userIdentities.issuer, issuer)),
    ),
  );
const linkIdentity = (p: OidcProfile, userId: string, ts: number) =>
  insertRow(userIdentities, {
    issuer: p.issuer,
    subject: p.subject,
    userId,
    createdAt: ts,
    lastLoginAt: ts,
  });

export const readOidcProfile = (
  config: OidcConfig,
  issuer: string,
  claims: OidcClaims,
): OidcProfile => ({
  issuer,
  subject: claims.sub,
  username: stringClaim(claims[config.claims.username]),
  email: stringClaim(claims[config.claims.email]),
  emailVerified: claims.email_verified === true || claims.email_verified === "true",
  name: stringClaim(claims[config.claims.name]),
  groups: groupsClaim(claims[config.claims.groups]),
});

export function resolveOidcUser(config: OidcConfig, profile: OidcProfile): UserRow {
  if (config.allowedGroups.length && !inAnyGroup(profile, config.allowedGroups))
    throw new OidcLoginError(
      "not_allowed",
      "Your account is not in a group that is allowed to use Carmel Agent.",
    );

  return db.transaction(() => {
    const ts = now();
    const linked = db
      .select({ user: users })
      .from(userIdentities)
      .innerJoin(users, eq(users.id, userIdentities.userId))
      .where(identityWhere(profile))
      .get()?.user;
    if (linked) {
      updateRows(userIdentities, { lastLoginAt: ts }, identityWhere(profile));
      return syncProfile(config, profile, linked, ts);
    }
    const matched = findMatchingUser(config, profile);
    if (matched) {
      linkIdentity(profile, matched.id, ts);
      return syncProfile(config, profile, matched, ts);
    }
    if (!config.autoCreate)
      throw new OidcLoginError(
        "not_linked",
        "No Carmel Agent account is linked to this sign-in. Ask an administrator to create one.",
      );
    return createUser(config, profile, ts);
  });
}

function findMatchingUser(config: OidcConfig, profile: OidcProfile) {
  for (const field of config.matchBy) {
    let candidates: UserRow[] = [];
    if (field === "username") {
      candidates = profile.username ? usersByLower(users.username, profile.username) : [];
    } else if (profile.email) {
      if (!profile.emailVerified && config.requireVerifiedEmail)
        console.warn(
          `OIDC: not matching ${profile.subject} by email because the provider did not mark it verified (set CARMEL_OIDC_REQUIRE_VERIFIED_EMAIL=false to trust it anyway).`,
        );
      else
        candidates = usersByLower(users.email, profile.email).filter(
          (c) => !linkedToIssuer(c.id, profile.issuer),
        );
    }
    if (candidates.length > 1)
      throw new OidcLoginError(
        "ambiguous_account",
        `More than one account has this ${field}. Ask an administrator to resolve the duplicate.`,
      );
    const candidate = candidates[0];
    if (!candidate) continue;
    if (linkedToIssuer(candidate.id, profile.issuer))
      throw new OidcLoginError(
        "already_linked",
        `The account with this ${field} is already linked to a different sign-in.`,
      );
    return candidate;
  }
  return undefined;
}

function createUser(config: OidcConfig, profile: OidcProfile, ts: number) {
  const firstAccount = !hasLoginCapableUser();
  const role = roleFromGroups(config, profile) ?? (firstAccount ? "admin" : "user");
  const placeholder = firstAccount
    ? findAll(users, isNull(users.passwordHash), users.createdAt)[0]
    : undefined;
  for (const [field, value, col, label] of [
    ["username", profile.username, users.username, `"${profile.username}"`],
    ["email", profile.email, users.email, `subject ${profile.subject}`],
  ] as const) {
    if (
      value &&
      !config.matchBy.includes(field) &&
      usersByLower(col, value).some(
        (u) => u.id !== placeholder?.id && !linkedToIssuer(u.id, profile.issuer),
      )
    )
      console.warn(
        `OIDC: creating a new account for ${label} although an existing account has that ${field}. Set CARMEL_OIDC_MATCH_BY=${field} to link to it instead.`,
      );
  }
  const username =
    profile.username &&
    !usersByLower(users.username, profile.username).some((u) => u.id !== placeholder?.id)
      ? profile.username
      : null;
  const values = {
    username,
    name: profile.name || profile.username || profile.email || "User",
    email: profile.email ?? "",
    role,
    updatedAt: ts,
  };
  const user = placeholder
    ? db.update(users).set(values).where(eq(users.id, placeholder.id)).returning().get()!
    : db
        .insert(users)
        .values({ id: id("user"), ...values, createdAt: ts })
        .returning()
        .get()!;
  linkIdentity(profile, user.id, ts);
  return user;
}

function syncProfile(config: OidcConfig, profile: OidcProfile, user: UserRow, ts: number) {
  const role = roleFromGroups(config, profile);
  const patch = {
    ...(profile.name && profile.name !== user.name ? { name: profile.name } : {}),
    ...(profile.email && profile.email !== user.email ? { email: profile.email } : {}),
    ...(role && role !== user.role ? { role } : {}),
  };
  return Object.keys(patch).length
    ? db
        .update(users)
        .set({ ...patch, updatedAt: ts })
        .where(eq(users.id, user.id))
        .returning()
        .get()!
    : user;
}
