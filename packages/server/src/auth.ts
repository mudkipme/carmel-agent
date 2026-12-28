import { and, asc, eq, gt, isNotNull, lte } from "drizzle-orm";
import type { ApiKeyAccess } from "@carmel-agent/shared";
import { authenticateApiKey } from "./services/api-keys.ts";
import type { Context, MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { authSessions, userIdentities, users } from "./db/schema.ts";
import { id, now } from "./db/seed.ts";
import { isDesktop } from "./desktop.ts";
import {
  byId,
  deleteRows,
  findAll,
  findOne,
  insertRow,
  updateRows,
} from "./services/db-helpers.ts";

const scrypt = promisify(scryptCallback);
const cookieName = "carmel_session";
const sessionDurationMs = 30 * 24 * 60 * 60 * 1000;
const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

const PUBLIC_PATHS = new Set([
  "/api/health",
  "/api/auth/login",
  "/api/auth/logout",
  "/api/auth/status",
  "/api/auth/setup",
  "/api/auth/oidc/login",
  "/api/auth/oidc/callback",
  "/api/auth/oidc/exchange",
]);

export type AuthVariables = { user: typeof users.$inferSelect; keyAccess?: ApiKeyAccess };

export const hasLoginCapableUser = () =>
  Boolean(findOne(users, isNotNull(users.passwordHash)) ?? findOne(userIdentities, undefined));

export async function hashPassword(password: string) {
  const salt = randomBytes(16).toString("base64url");
  const hash = (await scrypt(password, salt, 64)) as Buffer;
  return `scrypt$${salt}$${hash.toString("base64url")}`;
}

export async function verifyPassword(password: string, storedHash: string) {
  const [scheme, salt, hash] = storedHash.split("$");
  if (scheme !== "scrypt" || !salt || !hash) return false;
  const expected = Buffer.from(hash, "base64url");
  const actual = (await scrypt(password, salt, expected.length)) as Buffer;
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export async function createAuthSession(c: Context<{ Variables: AuthVariables }>, userId: string) {
  pruneExpiredAuthSessions();
  const token = randomBytes(32).toString("base64url");
  const createdAt = now();
  insertRow(authSessions, {
    id: id("auth_session"),
    userId,
    tokenHash: hashToken(token),
    expiresAt: createdAt + sessionDurationMs,
    createdAt,
  });
  setCookie(c, cookieName, token, {
    httpOnly: true,
    sameSite: "Lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: Math.floor(sessionDurationMs / 1000),
  });
}

export function clearAuthSession(c: Context) {
  const token = getCookie(c, cookieName);
  if (token) deleteRows(authSessions, eq(authSessions.tokenHash, hashToken(token)));
  deleteCookie(c, cookieName, { path: "/" });
}

export const pruneExpiredAuthSessions = (timestamp = now()) =>
  deleteRows(authSessions, lte(authSessions.expiresAt, timestamp));

function desktopUser() {
  const all = findAll(users, undefined, asc(users.createdAt));
  const user = all.find(({ role }) => role === "admin") ?? all[0]!;
  if (user.role === "admin") return user;
  updateRows(users, { role: "admin", updatedAt: now() }, eq(users.id, user.id));
  return { ...user, role: "admin" as const };
}

export function readAuthenticatedSession(token: string | undefined) {
  if (isDesktop()) return { user: desktopUser(), expiresAt: Infinity };
  if (!token) return undefined;
  const session = findOne(
    authSessions,
    and(eq(authSessions.tokenHash, hashToken(token)), gt(authSessions.expiresAt, now())),
  );
  if (!session) return undefined;
  const user = byId(users, session.userId);
  if (!user) {
    deleteRows(authSessions, eq(authSessions.id, session.id));
    return undefined;
  }
  return { user, expiresAt: session.expiresAt };
}

export const readAuthenticatedUser = (token: string | undefined) =>
  readAuthenticatedSession(token)?.user;

export function readSessionCookie(header: string | undefined) {
  for (const part of header?.split(";") ?? []) {
    const sep = part.indexOf("=");
    if (sep > 0 && part.slice(0, sep).trim() === cookieName) {
      try {
        return decodeURIComponent(part.slice(sep + 1).trim());
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

export const requireAuth: MiddlewareHandler<{ Variables: AuthVariables }> = async (c, next) => {
  if (c.req.path.startsWith("/api/integrations/")) {
    const token = c.req
      .header("authorization")
      ?.match(/^Bearer\s+(.+)$/i)?.[1]
      ?.trim();
    const auth = authenticateApiKey(token);
    if (!auth) return c.json({ error: "Invalid API key." }, 401);
    c.set("user", auth.user);
    c.set("keyAccess", auth.access);
    return next();
  }
  if (PUBLIC_PATHS.has(c.req.path) || c.req.path.startsWith("/api/public/")) return next();
  const token = getCookie(c, cookieName);
  const user = readAuthenticatedUser(token);
  if (!user) {
    if (token) deleteCookie(c, cookieName, { path: "/" });
    return c.json({ error: "Authentication required." }, 401);
  }
  c.set("user", user);
  await next();
};

export const requireAdmin: MiddlewareHandler<{ Variables: AuthVariables }> = async (c, next) =>
  c.get("user").role !== "admin"
    ? c.json({ error: "Administrator access required." }, 403)
    : next();
