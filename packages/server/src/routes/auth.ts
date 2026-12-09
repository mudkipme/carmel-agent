import { eq } from "drizzle-orm";
import * as S from "../openapi/schemas.ts";
import { createRouter, mount } from "../openapi/routes.ts";
import * as auth from "../auth.ts";
import { db } from "../db/index.ts";
import { users } from "../db/schema.ts";
import { id, now } from "../db/seed.ts";
import { HttpError } from "../errors.ts";
import { isPasswordLoginEnabled, readOidcConfig } from "../oidc/config.ts";
import { connectionIp } from "../security.ts";
import { serializeUser } from "../serializers.ts";
import { readBootstrapPayload } from "../services/bootstrap.ts";
import { createOidcAuthRoutes } from "./auth-oidc.ts";

const maxLoginFailures = 5;
const loginFailureWindowMs = 15 * 60 * 1000;
const maxTrackedLoginFailures = 10_000;
const loginFailures = new Map<string, { count: number; resetAt: number }>();

export function createAuthRoutes() {
  const route = createRouter();
  const on = mount(route, "Auth");
  route.route("/oidc", createOidcAuthRoutes());

  on(
    "POST /login login",
    {
      security: [],
      body: S.LoginRequestSchema,
      ok: [S.BootstrapPayloadSchema, "Signed-in bootstrap"],
      errors: [400, 401, 403, 429],
    },
    async (c) => {
      assertPasswordLogin();
      const body = c.req.valid("json");
      const username = body.username?.trim();
      if (!username || !body.password)
        throw new HttpError("Username and password are required.", 400);
      const attemptKey = `${connectionIp(c)}:${username.toLowerCase()}`;
      if (isLoginRateLimited(attemptKey))
        throw new HttpError("Too many failed login attempts. Try again later.", 429);
      const user = db.select().from(users).where(eq(users.username, username)).get();
      if (!user?.passwordHash || !(await auth.verifyPassword(body.password, user.passwordHash))) {
        recordFailedLogin(attemptKey);
        throw new HttpError("Invalid username or password.", 401);
      }
      loginFailures.delete(attemptKey);
      await auth.createAuthSession(c, user.id);
      return readBootstrapPayload(user.id);
    },
  );

  on("POST /logout logout", { security: [], ok: true }, (c) => auth.clearAuthSession(c));

  on(
    "GET /status getAuthStatus",
    { security: [], ok: [S.SetupStatusSchema, "Setup state"] },
    () => {
      const oidc = readOidcConfig();
      return {
        needsSetup: !auth.hasLoginCapableUser(),
        passwordLogin: isPasswordLoginEnabled(),
        ...(oidc ? { oidc: { providerName: oidc.providerName } } : {}),
      };
    },
  );

  on(
    "POST /setup setup",
    {
      security: [],
      body: S.SetupRequestSchema,
      status: 201,
      ok: [S.BootstrapPayloadSchema, "Initial bootstrap"],
      errors: [400, 403],
    },
    async (c) => {
      assertPasswordLogin();
      if (auth.hasLoginCapableUser()) throw new HttpError("Setup has already been completed.", 403);
      const { password, email, name, username: rawUsername } = c.req.valid("json");
      const username = rawUsername.trim();
      if (!username || !password) throw new HttpError("Username and password are required.", 400);
      if (password.length < 8) throw new HttpError("Password must be at least 8 characters.", 400);
      const placeholder = db
        .select()
        .from(users)
        .all()
        .find((u) => !u.passwordHash);
      const userId = placeholder?.id ?? id("user");
      const ts = now();
      const fields = {
        username,
        passwordHash: await auth.hashPassword(password),
        name: name?.trim() || username,
        email: email?.trim() || `${username}@local`,
        role: "admin" as const,
        updatedAt: ts,
      };
      db.insert(users)
        .values({ ...fields, id: userId, createdAt: placeholder?.createdAt ?? ts })
        .onConflictDoUpdate({ target: users.id, set: fields })
        .run();
      await auth.createAuthSession(c, userId);
      return readBootstrapPayload(userId);
    },
  );

  on(
    "POST /account updateAccount",
    { body: S.AccountRequestSchema, ok: [S.UserSchema, "User"], errors: [400] },
    async (c) => {
      const user = c.get("user");
      const body = c.req.valid("json");
      const email = body.email.trim();
      if (!body.currentPassword) throw new HttpError("Current password is required.", 400);
      if (!email) throw new HttpError("Email is required.", 400);
      if (
        !user.passwordHash ||
        !(await auth.verifyPassword(body.currentPassword, user.passwordHash))
      )
        throw new HttpError("Current password is incorrect.", 400);
      const newPassword = body.newPassword?.trim();
      if (newPassword && newPassword.length < 8)
        throw new HttpError("New password must be at least 8 characters.", 400);
      db.update(users)
        .set({
          email,
          ...(newPassword ? { passwordHash: await auth.hashPassword(newPassword) } : {}),
          updatedAt: now(),
        })
        .where(eq(users.id, user.id))
        .run();
      return serializeUser(db.select().from(users).where(eq(users.id, user.id)).get()!);
    },
  );

  return route;
}

function assertPasswordLogin() {
  if (!isPasswordLoginEnabled())
    throw new HttpError("Password sign-in is disabled on this server.", 403);
}

function isLoginRateLimited(key: string, ts = Date.now()) {
  const cur = loginFailures.get(key);
  if (!cur) return false;
  if (cur.resetAt <= ts) return (loginFailures.delete(key), false);
  return cur.count >= maxLoginFailures;
}

function recordFailedLogin(key: string, ts = Date.now()) {
  if (loginFailures.size >= maxTrackedLoginFailures) {
    for (const [k, entry] of loginFailures) if (entry.resetAt <= ts) loginFailures.delete(k);
    while (loginFailures.size >= maxTrackedLoginFailures)
      loginFailures.delete(loginFailures.keys().next().value!);
  }
  const cur = loginFailures.get(key);
  loginFailures.set(
    key,
    !cur || cur.resetAt <= ts
      ? { count: 1, resetAt: ts + loginFailureWindowMs }
      : { ...cur, count: cur.count + 1 },
  );
}
