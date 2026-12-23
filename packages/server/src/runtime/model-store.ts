import type BetterSqlite3 from "better-sqlite3";
import {
  isModelType,
  type AnyModel,
  type Api,
  type Model,
  type ModelsStore,
  type ModelsStoreEntry,
} from "@earendil-works/pi-ai";
import { sqlite } from "../db/index.ts";

type StoredCatalogRow = {
  models: string;
  checkedAt: number | null;
  lastModified: number | null;
  etag: string | null;
  source: string | null;
};

function readCatalogRow(
  database: BetterSqlite3.Database,
  providerId: string,
): { ok: true; entry?: ModelsStoreEntry } | { ok: false } {
  const row = database
    .prepare(
      "SELECT models, checked_at AS checkedAt, last_modified AS lastModified, etag, source FROM model_catalogs WHERE provider_id = ?",
    )
    .get(providerId) as StoredCatalogRow | undefined;
  if (!row) return { ok: true };
  try {
    const models = JSON.parse(row.models) as unknown;
    if (!Array.isArray(models)) return { ok: false };
    return {
      ok: true,
      entry: {
        models: models as AnyModel[],
        checkedAt: row.checkedAt ?? undefined,
        lastModified: row.lastModified ?? undefined,
        etag: row.etag ?? undefined,
        source: row.source ?? undefined,
      },
    };
  } catch {
    return { ok: false };
  }
}

export class SqliteModelsStore implements ModelsStore {
  constructor(private readonly database: BetterSqlite3.Database = sqlite) {}

  async read(providerId: string): Promise<ModelsStoreEntry | undefined> {
    const result = readCatalogRow(this.database, providerId);
    if (!result.ok) {
      await this.delete(providerId);
      return undefined;
    }
    return result.entry;
  }

  async write(providerId: string, entry: ModelsStoreEntry): Promise<void> {
    this.database
      .prepare(
        `INSERT INTO model_catalogs (provider_id, models, checked_at, last_modified, etag, source) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(provider_id) DO UPDATE SET models = excluded.models, checked_at = excluded.checked_at, last_modified = excluded.last_modified, etag = excluded.etag, source = excluded.source`,
      )
      .run(
        providerId,
        JSON.stringify(entry.models),
        entry.checkedAt ?? null,
        entry.lastModified ?? null,
        entry.etag ?? null,
        entry.source ?? null,
      );
    catalogCache.delete(providerId);
  }

  async delete(providerId: string): Promise<void> {
    this.database.prepare("DELETE FROM model_catalogs WHERE provider_id = ?").run(providerId);
    catalogCache.delete(providerId);
  }
}

export const modelCatalogStore = new SqliteModelsStore();
const catalogCache = new Map<string, Map<string, Model<Api>>>();

export function getCachedCatalogModel(
  providerId: string,
  modelId: string,
  database: BetterSqlite3.Database = sqlite,
): Model<Api> | undefined {
  // Only Pi can restore a Radius catalog for the current gateway.
  if (providerId === "radius") return undefined;
  let cached = catalogCache.get(providerId);
  if (!cached) {
    cached = new Map();
    const res = readCatalogRow(database, providerId);
    if (res.ok && res.entry) {
      for (const m of res.entry.models) if (m?.id && isModelType(m, "chat")) cached.set(m.id, m);
    }
    catalogCache.set(providerId, cached);
  }
  return cached.get(modelId);
}

export const resetCatalogCache = () => catalogCache.clear();
