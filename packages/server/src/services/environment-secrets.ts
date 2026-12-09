import {
  agentSecretNameError,
  reservedAgentSecretNames,
  type EnvironmentSecret,
  type SessionSecret,
} from "@carmel-agent/shared";
import { and, asc, eq, isNull, or } from "drizzle-orm";
import { db } from "../db/index.ts";
import { agents, environmentSecrets as ES, environments, sessions } from "../db/schema.ts";
import { now } from "../db/seed.ts";
import { HttpError, errorMessage } from "../errors.ts";
import { resolveAgentWorkspace } from "../runtime/sandbox/container-manager.ts";
import { readWorkspaceDotEnvFile, workspaceDotEnvAvailable } from "../runtime/workspace-dotenv.ts";
import { encryptSubmittedSecret, protectSecret, revealSecret } from "../security.ts";
import {
  byId,
  columnValues,
  deleteRows,
  findAll,
  findOne,
  insertRow,
  updateRows,
} from "./db-helpers.ts";

type SecretRecord = typeof ES.$inferSelect;
type SessionRecord = typeof sessions.$inferSelect;

const envWhere = (envId: string) => and(eq(ES.environmentId, envId), isNull(ES.sessionId));
const isValidValue = (v: string, max: number) => Boolean(v) && v.length <= max && !v.includes("\0");
const sessionEnvId = (s: SessionRecord) => byId(agents, s.agentId)!.environmentId;

function assertEnvironmentOwner(userId: string, environmentId: string) {
  const env = byId(environments, environmentId);
  if (!env) throw new HttpError("Environment not found.", 404);
  if (env.ownerUserId !== userId) throw new HttpError("Environment secrets are owner-only.", 403);
  return env;
}

export function assertSessionOwner(userId: string, sessionId: string) {
  const session = byId(sessions, sessionId);
  if (!session || session.userId !== userId) throw new HttpError("Session not found.", 404);
  return session;
}

export const serializeCredential = (r: SecretRecord): SessionSecret => ({
  id: r.id,
  name: r.name,
  scope: r.sessionId ? "session" : "agent",
  updatedAt: r.updatedAt,
});
const serializeEnvSecret = (r: SecretRecord): EnvironmentSecret => ({
  environmentId: r.environmentId,
  name: r.name,
  updatedAt: r.updatedAt,
});
const readSecretRow = (envId: string, name: string, sessionId?: string) =>
  findOne(
    ES,
    sessionId
      ? and(eq(ES.sessionId, sessionId), eq(ES.name, name))
      : and(envWhere(envId), eq(ES.name, name)),
  );
const sessionSecretRows = (session: SessionRecord, includeDefaults = true) =>
  findAll(
    ES,
    includeDefaults
      ? or(envWhere(sessionEnvId(session)), eq(ES.sessionId, session.id))
      : eq(ES.sessionId, session.id),
  );

function effectiveSecrets(records: SecretRecord[]) {
  const map = new Map<string, SecretRecord>();
  for (const r of records) if (!r.sessionId) map.set(r.name, r);
  for (const r of records) if (r.sessionId) map.set(r.name, r);
  return map;
}

function assertNameAndValue(name: string, value: string, maxLen: number) {
  const err = agentSecretNameError(name);
  if (err) throw new HttpError(err, 400);
  if (!isValidValue(value, maxLen)) throw new HttpError("Invalid secret value.", 400);
}

function agentFolder(userId: string, environmentId: string, agentId: string) {
  const env = assertEnvironmentOwner(userId, environmentId);
  const agent = findOne(
    agents,
    and(eq(agents.id, agentId), eq(agents.environmentId, environmentId)),
  );
  if (!agent) throw new HttpError("Agent not found in this environment.", 404);
  return resolveAgentWorkspace(agent, env).hostPath;
}

function protectSubmittedSecret(value: string): string {
  if (!value.startsWith("enc:v1:")) return protectSecret(value)!;
  try {
    return encryptSubmittedSecret(value);
  } catch {
    throw new HttpError(
      "Configure CARMEL_SECRET_KEY before storing credentials with the internal encryption prefix.",
      503,
    );
  }
}

function decryptSecret(row: SecretRecord) {
  try {
    return revealSecret(row.value) ?? "";
  } catch (error) {
    throw new Error(
      `Cannot decrypt the secret "${row.name}": ${errorMessage(error, String(error))}`,
    );
  }
}

export function readEnvironmentSecrets(userId: string, environmentId: string): EnvironmentSecret[] {
  assertEnvironmentOwner(userId, environmentId);
  return findAll(ES, envWhere(environmentId), asc(ES.name)).map(serializeEnvSecret);
}

export const environmentWorkspaceDotEnvStatus = (
  userId: string,
  environmentId: string,
  agentId: string,
) => ({ available: workspaceDotEnvAvailable(agentFolder(userId, environmentId, agentId)) });

export function importEnvironmentWorkspaceDotEnv(
  userId: string,
  environmentId: string,
  agentId: string,
) {
  const entries = readWorkspaceDotEnvFile(agentFolder(userId, environmentId, agentId));
  if (!entries) throw new HttpError("No readable .env file in the working folder.", 404);
  return db.transaction(() => {
    let imported = 0,
      skippedExisting = 0,
      skippedInvalid = 0;
    const existing = new Set(columnValues(ES, ES.name, envWhere(environmentId)));
    for (const [name, value] of Object.entries(entries)) {
      if (agentSecretNameError(name) || !isValidValue(value, 8192)) skippedInvalid++;
      else if (existing.has(name)) skippedExisting++;
      else {
        const ts = now();
        const res = insertRow(
          ES,
          {
            environmentId,
            name,
            value: protectSubmittedSecret(value),
            createdAt: ts,
            updatedAt: ts,
          },
          true,
        );
        if (res.changes) imported++;
        else skippedExisting++;
      }
    }
    return { imported, skippedExisting, skippedInvalid };
  });
}

export function writeEnvironmentSecret(
  userId: string,
  environmentId: string,
  name: string,
  value: string,
): EnvironmentSecret {
  assertEnvironmentOwner(userId, environmentId);
  assertNameAndValue(name, value, 8192);
  const ts = now();
  const current = readSecretRow(environmentId, name);
  const fields = {
    environmentId,
    name,
    value: protectSubmittedSecret(value),
    createdAt: current?.createdAt ?? ts,
    updatedAt: ts,
  };
  if (current) updateRows(ES, fields, eq(ES.id, current.id));
  else insertRow(ES, fields);
  return serializeEnvSecret(readSecretRow(environmentId, name)!);
}

export function deleteEnvironmentSecret(userId: string, environmentId: string, name: string) {
  assertEnvironmentOwner(userId, environmentId);
  const row = readSecretRow(environmentId, name);
  if (!row) throw new HttpError("Secret not found.", 404);
  deleteRows(ES, eq(ES.id, row.id));
}

export function readEnvironmentSecretEnv(
  environmentId: string,
  sessionId?: string,
): Array<{ name: string; value: string }> {
  if (sessionId) {
    const session = byId(sessions, sessionId);
    if (!session || sessionEnvId(session) !== environmentId)
      throw new HttpError("Session not found.", 404);
  }
  const records = findAll(
    ES,
    sessionId ? or(envWhere(environmentId), eq(ES.sessionId, sessionId)) : envWhere(environmentId),
  ).filter((r) => !reservedAgentSecretNames.has(r.name));
  return [...effectiveSecrets(records).values()].map((r) => ({
    name: r.name,
    value: decryptSecret(r),
  }));
}

export function readSessionSecrets(userId: string, sessionId: string): SessionSecret[] {
  const session = assertSessionOwner(userId, sessionId);
  const ownsEnv = byId(environments, sessionEnvId(session))?.ownerUserId === userId;
  return [...effectiveSecrets(sessionSecretRows(session, ownsEnv)).values()]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(serializeCredential);
}

export function findAvailableSecret(sessionId: string, name: string) {
  const session = byId(sessions, sessionId);
  if (!session) throw new HttpError("Session not found.", 404);
  const records = sessionSecretRows(session).filter((r) => r.name === name);
  const row = records.find((r) => r.sessionId === sessionId) ?? records[0];
  if (!row) return undefined;
  decryptSecret(row);
  return serializeCredential(row);
}

export function storeSessionSecret(userId: string, sessionId: string, name: string, value: string) {
  const session = assertSessionOwner(userId, sessionId);
  assertNameAndValue(name, value, 65536);
  const environmentId = sessionEnvId(session);
  if (readSecretRow(environmentId, name, sessionId))
    throw new HttpError(
      "This session credential already exists. Revoke it before replacing it.",
      409,
    );
  let encrypted: string;
  try {
    encrypted = encryptSubmittedSecret(value);
  } catch {
    throw new HttpError("Configure CARMEL_SECRET_KEY before storing session credentials.", 503);
  }
  const ts = now();
  const row = {
    id: crypto.randomUUID(),
    environmentId,
    sessionId,
    name,
    value: encrypted,
    createdAt: ts,
    updatedAt: ts,
  };
  insertRow(ES, row);
  return serializeCredential(row);
}

function moveSecretScope(
  userId: string,
  sessionId: string,
  secretId: string,
  toEnvironment: boolean,
): SessionSecret {
  const session = assertSessionOwner(userId, sessionId);
  const environmentId = sessionEnvId(session);
  assertEnvironmentOwner(userId, environmentId);
  return db.transaction(() => {
    const row = toEnvironment
      ? sessionSecretRows(session).find((r) => r.id === secretId)
      : findOne(ES, and(eq(ES.id, secretId), envWhere(environmentId)));
    if (!row) throw new HttpError("Secret not found.", 404);
    if (toEnvironment && !row.sessionId) return serializeCredential(row);
    if (readSecretRow(environmentId, row.name, toEnvironment ? undefined : sessionId))
      throw new HttpError(
        toEnvironment
          ? "An environment credential with this name already exists. It was not overwritten."
          : "This session already has a credential with this name.",
        409,
      );
    const updatedAt = now();
    const patch = toEnvironment
      ? { environmentId, sessionId: null, updatedAt }
      : { sessionId, updatedAt };
    updateRows(ES, patch, eq(ES.id, row.id));
    return serializeCredential({ ...row, ...patch });
  });
}

export const promoteSessionSecret = (userId: string, sessionId: string, secretId: string) =>
  moveSecretScope(userId, sessionId, secretId, true);
export const demoteEnvironmentSecret = (userId: string, sessionId: string, secretId: string) =>
  moveSecretScope(userId, sessionId, secretId, false);

export function revokeSessionSecret(userId: string, sessionId: string, secretId: string) {
  const session = assertSessionOwner(userId, sessionId);
  const row = sessionSecretRows(session).find((r) => r.id === secretId);
  if (!row) throw new HttpError("Secret not found.", 404);
  if (!row.sessionId) assertEnvironmentOwner(userId, row.environmentId);
  deleteRows(ES, eq(ES.id, secretId));
}
