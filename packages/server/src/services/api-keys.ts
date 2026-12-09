import type { ApiKey, ApiKeyCreated } from "@carmel-agent/shared";
import { and, asc, eq } from "drizzle-orm";
import { createHash, randomBytes } from "node:crypto";
import { apiKeys, users } from "../db/schema.ts";
import { id, now } from "../db/seed.ts";
import { byId, deleteRows, findAll, findOne, insertRow, updateRows } from "./db-helpers.ts";

type ApiKeyRecord = typeof apiKeys.$inferSelect;
const KEY_PREFIX = "carmel-";
const hashApiKey = (key: string) => createHash("sha256").update(key).digest("hex");
const serializeApiKey = (r: ApiKeyRecord): ApiKey => ({
  id: r.id,
  name: r.name,
  prefix: r.prefix,
  lastUsedAt: r.lastUsedAt ?? undefined,
  createdAt: r.createdAt,
});

export const readApiKeys = (userId: string): ApiKey[] =>
  findAll(apiKeys, eq(apiKeys.userId, userId), asc(apiKeys.createdAt)).map(serializeApiKey);

export function createApiKey(userId: string, name: string): ApiKeyCreated {
  const key = `${KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
  const record: ApiKeyRecord = {
    id: id("api_key"),
    userId,
    name: name.trim(),
    prefix: key.slice(0, KEY_PREFIX.length + 6),
    keyHash: hashApiKey(key),
    lastUsedAt: null,
    createdAt: now(),
  };
  insertRow(apiKeys, record);
  return { ...serializeApiKey(record), key };
}

export const deleteApiKey = (userId: string, apiKeyId: string) =>
  deleteRows(apiKeys, and(eq(apiKeys.id, apiKeyId), eq(apiKeys.userId, userId))).changes > 0;

export function authenticateApiKey(key: string | undefined) {
  if (!key?.startsWith(KEY_PREFIX)) return undefined;
  const record = findOne(apiKeys, eq(apiKeys.keyHash, hashApiKey(key)));
  const user = record ? byId(users, record.userId) : undefined;
  if (!record || !user) return undefined;
  const ts = now();
  if (!record.lastUsedAt || ts - record.lastUsedAt >= 60_000)
    updateRows(apiKeys, { lastUsedAt: ts }, eq(apiKeys.id, record.id));
  return user;
}
