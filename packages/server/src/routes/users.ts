import { z } from "zod";
import { asc, eq, inArray } from "drizzle-orm";
import * as Shared from "@carmel-agent/shared";
import { createRouter, mount } from "../openapi/routes.ts";
import { CreateUserRequestSchema, UserSchema } from "../openapi/schemas.ts";
import { hashPassword, requireAdmin } from "../auth.ts";
import { db } from "../db/index.ts";
import * as T from "../db/schema.ts";
import { id, now } from "../db/seed.ts";
import { HttpError } from "../errors.ts";
import { serializeUser } from "../serializers.ts";
import { readActiveRunLeaseForUser } from "../services/active-run-lease.ts";
import { readUsableModelRef } from "../services/agent-access.ts";
import { deletePiSessions } from "../services/pi-session-storage.ts";
import { assertNoActiveRun } from "./active-run-conflict.ts";

export function createUserRoutes() {
  const route = createRouter();
  const on = mount(route, "Users");
  const onAdmin = mount(route, "Users", { middleware: requireAdmin });

  onAdmin("GET /users listUsers", { ok: [z.array(UserSchema), "Users"] }, () =>
    db.select().from(T.users).orderBy(asc(T.users.createdAt)).all().map(serializeUser),
  );

  onAdmin(
    "POST /users createUser",
    { body: CreateUserRequestSchema, status: 201, ok: [UserSchema, "User"], errors: [400, 409] },
    async (c) => {
      const body = c.req.valid("json");
      const username = body.username.trim();
      if (!username || !body.email.trim())
        throw new HttpError("Username and email are required.", 400);
      if (body.password.length < 8)
        throw new HttpError("Password must be at least 8 characters.", 400);
      if (db.select({ id: T.users.id }).from(T.users).where(eq(T.users.username, username)).get())
        throw new HttpError("That username is already taken.", 409);
      const ts = now();
      const userId = id("user");
      db.insert(T.users)
        .values({
          id: userId,
          username,
          passwordHash: await hashPassword(body.password),
          name: body.name?.trim() || username,
          email: body.email.trim(),
          role: body.role ?? "user",
          createdAt: ts,
          updatedAt: ts,
        })
        .run();
      return serializeUser(requireUser(userId));
    },
  );

  onAdmin(
    "PATCH /users/{id} updateUserRole",
    { body: Shared.updateUserRoleRequestSchema, ok: [UserSchema, "User"], errors: [400, 404] },
    (c) => {
      const targetId = c.req.param("id");
      if (targetId === c.get("user").id)
        throw new HttpError("You cannot change your own role.", 400);
      requireUser(targetId);
      db.update(T.users)
        .set({ role: c.req.valid("json").role, updatedAt: now() })
        .where(eq(T.users.id, targetId))
        .run();
      return serializeUser(requireUser(targetId));
    },
  );

  onAdmin(
    "POST /users/{id}/password resetUserPassword",
    { body: Shared.adminPasswordResetRequestSchema, ok: true, errors: [400, 404] },
    async (c) => {
      const targetId = c.req.param("id");
      requireUser(targetId);
      const { password } = c.req.valid("json");
      if (password.length < 8) throw new HttpError("Password must be at least 8 characters.", 400);
      db.update(T.users)
        .set({ passwordHash: await hashPassword(password), updatedAt: now() })
        .where(eq(T.users.id, targetId))
        .run();
      db.delete(T.authSessions).where(eq(T.authSessions.userId, targetId)).run();
    },
  );

  onAdmin("DELETE /users/{id} deleteUser", { ok: true, errors: [400, 404, 409] }, async (c) => {
    const adminId = c.get("user").id;
    const targetId = c.req.param("id");
    if (targetId === adminId) throw new HttpError("You cannot delete your own account.", 400);
    requireUser(targetId);
    assertNoActiveRun(readActiveRunLeaseForUser(targetId));
    await deletePiSessions(
      db.select().from(T.sessions).where(eq(T.sessions.userId, targetId)).all(),
    );

    const ts = now();
    db.transaction((tx) => {
      for (const table of [T.agents, T.environments, T.modelRefs] as const)
        tx.update(table)
          .set({ ownerUserId: adminId, updatedAt: ts })
          .where(eq(table.ownerUserId, targetId))
          .run();
      tx.update(T.providerConfigs)
        .set({ userId: adminId, updatedAt: ts })
        .where(eq(T.providerConfigs.userId, targetId))
        .run();
      const taskIds = tx
        .select({ id: T.agentTasks.id })
        .from(T.agentTasks)
        .where(eq(T.agentTasks.userId, targetId))
        .all()
        .map((t) => t.id);
      if (taskIds.length)
        tx.delete(T.agentTaskRuns).where(inArray(T.agentTaskRuns.taskId, taskIds)).run();
      for (const table of [
        T.agentTasks,
        T.issues,
        T.providerKeys,
        T.agentHomes,
        T.sessions,
        T.authSessions,
        T.apiKeys,
        T.userIdentities,
      ] as const)
        tx.delete(table).where(eq(table.userId, targetId)).run();
      tx.delete(T.users).where(eq(T.users.id, targetId)).run();
    });
  });

  on(
    "PUT /users/{id} updateUserProfile",
    { body: Shared.userRequestSchema, ok: [UserSchema, "User"], errors: [403, 404] },
    (c) => {
      const userId = c.get("user").id;
      if (c.req.param("id") !== userId)
        throw new HttpError("You can only update your own profile.", 403);
      const user = c.req.valid("json");
      const fastTaskModelRefId = user.fastTaskModelRefId?.trim() || null;
      if (fastTaskModelRefId && !readUsableModelRef(userId, fastTaskModelRefId))
        throw new HttpError("Fast task model not found.", 404);
      db.update(T.users)
        .set({ name: user.name, fastTaskModelRefId, updatedAt: now() })
        .where(eq(T.users.id, userId))
        .run();
      return serializeUser(requireUser(userId));
    },
  );

  return route;
}

function requireUser(userId: string) {
  const user = db.select().from(T.users).where(eq(T.users.id, userId)).get();
  if (!user) throw new HttpError("User not found.", 404);
  return user;
}
