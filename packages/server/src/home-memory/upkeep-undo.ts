import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { dataDir } from "../paths.ts";
import type { homeMemories } from "../db/schema.ts";

export type HomeMemoryRowSnapshot = typeof homeMemories.$inferSelect;

export interface HomeMemoryUndoSnapshot {
  at: number;
  rows: HomeMemoryRowSnapshot[];
}

const MAX_UNDO_SNAPSHOTS = 3;

function undoFilePath(userId: string, agentId: string): string {
  const hash = createHash("sha256")
    .update(JSON.stringify([userId, agentId]))
    .digest("hex");
  return resolve(dataDir, "home-memory-undo", `${hash}.json`);
}

function readUndoSnapshots(userId: string, agentId: string): HomeMemoryUndoSnapshot[] {
  const filePath = undoFilePath(userId, agentId);
  if (!existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is HomeMemoryUndoSnapshot =>
        typeof item === "object" &&
        item !== null &&
        typeof (item as HomeMemoryUndoSnapshot).at === "number" &&
        Array.isArray((item as HomeMemoryUndoSnapshot).rows),
    );
  } catch {
    return [];
  }
}

function writeUndoSnapshots(userId: string, agentId: string, snapshots: HomeMemoryUndoSnapshot[]) {
  const filePath = undoFilePath(userId, agentId);
  if (!snapshots.length) {
    rmSync(filePath, { force: true });
    return;
  }
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(snapshots.slice(-MAX_UNDO_SNAPSHOTS)), "utf8");
}

export function hasHomeMemoryUpkeepUndo(userId: string, agentId: string): boolean {
  return readUndoSnapshots(userId, agentId).length > 0;
}

export function pushHomeMemoryUndoSnapshot(
  userId: string,
  agentId: string,
  snapshot: HomeMemoryUndoSnapshot,
) {
  const current = readUndoSnapshots(userId, agentId);
  current.push(snapshot);
  writeUndoSnapshots(userId, agentId, current);
}

export function popHomeMemoryUndoSnapshot(
  userId: string,
  agentId: string,
): HomeMemoryUndoSnapshot | null {
  const current = readUndoSnapshots(userId, agentId);
  const latest = current.pop() ?? null;
  if (!latest) return null;
  writeUndoSnapshots(userId, agentId, current);
  return latest;
}
