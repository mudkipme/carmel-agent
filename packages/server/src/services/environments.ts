import type { Environment, EnvironmentCommand, UserRole } from "@carmel-agent/shared";
import { asc, eq } from "drizzle-orm";
import { statSync } from "node:fs";
import { db } from "../db/index.ts";
import { agents, environmentSecrets, environments } from "../db/schema.ts";
import { id, now } from "../db/seed.ts";
import { HttpError } from "../errors.ts";
import { environmentStorageDir } from "../paths.ts";
import { deleteBrowserControl } from "../runtime/browser-control.ts";
import { closeEnvironmentBrowsers } from "../runtime/sandbox/browser-sessions.ts";
import {
  discardEnvironmentContainer,
  mountedFolder,
  type EnvironmentRecord,
} from "../runtime/sandbox/container-manager.ts";
import { closeEnvironmentTerminals } from "../runtime/sandbox/terminal-sessions.ts";
import { byId, findAll, insertRow, updateRows } from "./db-helpers.ts";

export type { EnvironmentRecord };

export const readEnvironment = (environmentId: string) => byId(environments, environmentId);

export function readAgentEnvironment(agent: { id: string; environmentId: string }) {
  const env = readEnvironment(agent.environmentId);
  if (!env) throw new Error(`Environment for agent ${agent.id} not found.`);
  return env;
}

export function readOwnedEnvironment(userId: string, environmentId: string) {
  const env = readEnvironment(environmentId);
  return env?.ownerUserId === userId ? env : undefined;
}

export const readOwnedEnvironments = (userId: string) =>
  findAll(environments, eq(environments.ownerUserId, userId), asc(environments.createdAt));

export const environmentAgents = (environmentId: string) =>
  db
    .select({
      id: agents.id,
      name: agents.name,
      permissions: agents.permissions,
      workingDir: agents.workingDir,
    })
    .from(agents)
    .where(eq(agents.environmentId, environmentId))
    .orderBy(asc(agents.createdAt))
    .all();

export const serializeEnvironment = (env: EnvironmentRecord): Environment => ({
  id: env.id,
  ownerUserId: env.ownerUserId,
  name: env.name,
  mounts: env.mounts,
  network: env.network,
  agents: environmentAgents(env.id).map(({ id, name }) => ({ id, name })),
  createdAt: env.createdAt,
  updatedAt: env.updatedAt,
});

export function assertEnvironmentHostPathAccess(
  role: UserRole,
  command: Pick<EnvironmentCommand, "mounts">,
) {
  if (role !== "admin" && command.mounts.length > 0)
    throw new HttpError("Host mounts are admin-only.", 403);
}

export function resolveAgentWorkingDir(
  environment: Pick<EnvironmentRecord, "mounts"> | undefined,
  workingDir: string,
) {
  if (!workingDir) return "";
  const folder = environment && mountedFolder(environment.mounts, workingDir);
  if (!folder)
    throw new HttpError("The working folder must be inside one of the environment's mounts.", 400);
  if (!statSync(folder.hostPath, { throwIfNoEntry: false })?.isDirectory())
    throw new HttpError(`Folder not found: ${folder.containerPath}`, 400);
  return folder.containerPath;
}

export function writeEnvironment(
  user: { id: string; role: UserRole },
  command: EnvironmentCommand,
  current?: EnvironmentRecord,
): EnvironmentRecord {
  assertEnvironmentHostPathAccess(user.role, command);
  if (current) {
    const stranded = environmentAgents(current.id).find(
      (a) => a.workingDir && !mountedFolder(command.mounts, a.workingDir),
    );
    if (stranded)
      throw new HttpError(
        `${stranded.name} works in ${stranded.workingDir}, which would no longer be mounted.`,
        409,
      );
  }
  const environmentId = current?.id ?? id("env");
  const ts = now();
  const fields = {
    name: command.name,
    mounts: command.mounts,
    network: command.network,
    updatedAt: ts,
  };
  if (current) updateRows(environments, fields, eq(environments.id, current.id));
  else
    insertRow(environments, {
      ...fields,
      id: environmentId,
      ownerUserId: user.id,
      storageDir: environmentStorageDir(environmentId),
      createdAt: ts,
    });
  return readEnvironment(environmentId)!;
}

export function closeEnvironmentSessions(environmentId: string, reason: string) {
  closeEnvironmentTerminals(environmentId, reason);
  closeEnvironmentBrowsers(environmentId);
}

export function releaseUnusedBrowserControl(environmentId: string) {
  if (!environmentAgents(environmentId).some((a) => a.permissions.bash))
    deleteBrowserControl(environmentId);
}

export async function deleteEnvironment(environment: EnvironmentRecord) {
  if (environmentAgents(environment.id).length > 0)
    throw new HttpError("Environment is used by agents.", 409);
  closeEnvironmentSessions(environment.id, "The environment was deleted.");
  deleteBrowserControl(environment.id);
  db.transaction((tx) => {
    tx.delete(environmentSecrets).where(eq(environmentSecrets.environmentId, environment.id)).run();
    tx.delete(environments).where(eq(environments.id, environment.id)).run();
  });
  await discardEnvironmentContainer(environment);
}
