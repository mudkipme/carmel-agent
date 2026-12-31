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
import { purgeHomeMemoryIndex } from "../home-memory/index.ts";
import { serializeUser } from "../serializers.ts";
import { readActiveRunLeaseForUser } from "../services/active-run-lease.ts";
import { readUsableModelRef } from "../services/agent-access.ts";
import {
  byId,
  columnValues,
  deleteRows,
  findAll,
  findOne,
  insertRow,
  updateRows,
} from "../services/db-helpers.ts";
import { deletePiSessions } from "../services/pi-session-storage.ts";
import { assertNoActiveRun } from "./active-run-conflict.ts";

export function createUserRoutes() {
  const route = createRouter();
  const on = mount(route, "Users");
  const onAdmin = mount(route, "Users", { middleware: requireAdmin });

  onAdmin("GET /users listUsers", { ok: [z.array(UserSchema), "Users"] }, () =>
    findAll(T.users, undefined, asc(T.users.createdAt)).map(serializeUser),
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
      if (findOne(T.users, eq(T.users.username, username)))
        throw new HttpError("That username is already taken.", 409);
      const ts = now();
      const userId = id("user");
      insertRow(T.users, {
        id: userId,
        username,
        passwordHash: await hashPassword(body.password),
        name: body.name?.trim() || username,
        email: body.email.trim(),
        role: body.role ?? "user",
        createdAt: ts,
        updatedAt: ts,
      });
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
      updateRows(
        T.users,
        { role: c.req.valid("json").role, updatedAt: now() },
        eq(T.users.id, targetId),
      );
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
      updateRows(
        T.users,
        { passwordHash: await hashPassword(password), updatedAt: now() },
        eq(T.users.id, targetId),
      );
      deleteRows(T.authSessions, eq(T.authSessions.userId, targetId));
    },
  );

  onAdmin("DELETE /users/{id} deleteUser", { ok: true, errors: [400, 404, 409] }, async (c) => {
    const adminId = c.get("user").id;
    const targetId = c.req.param("id");
    if (targetId === adminId) throw new HttpError("You cannot delete your own account.", 400);
    requireUser(targetId);
    assertNoActiveRun(readActiveRunLeaseForUser(targetId));
    for (const home of findAll(T.homeMemorySettings, eq(T.homeMemorySettings.userId, targetId)))
      await purgeHomeMemoryIndex(targetId, home.agentId);
    await deletePiSessions(findAll(T.sessions, eq(T.sessions.userId, targetId)));

    const ts = now();
    db.transaction(() => {
      for (const table of [T.agents, T.environments, T.modelRefs] as const)
        updateRows(table, { ownerUserId: adminId, updatedAt: ts }, eq(table.ownerUserId, targetId));
      updateRows(
        T.providerConfigs,
        { userId: adminId, updatedAt: ts },
        eq(T.providerConfigs.userId, targetId),
      );
      const taskIds = columnValues(
        T.agentTasks,
        T.agentTasks.id,
        eq(T.agentTasks.userId, targetId),
      );
      if (taskIds.length) deleteRows(T.agentTaskRuns, inArray(T.agentTaskRuns.taskId, taskIds));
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
        deleteRows(table, eq(table.userId, targetId));
      deleteRows(T.users, eq(T.users.id, targetId));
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
      updateRows(
        T.users,
        { name: user.name, fastTaskModelRefId, updatedAt: now() },
        eq(T.users.id, userId),
      );
      return serializeUser(requireUser(userId));
    },
  );

  return route;
}

function requireUser(userId: string) {
  const user = byId(T.users, userId);
  if (!user) throw new HttpError("User not found.", 404);
  return user;
}
