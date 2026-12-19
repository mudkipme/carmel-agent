import { fileURLToPath } from "node:url";
import type BetterSqlite3 from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";

export function initializeSchema(sqlite: BetterSqlite3.Database) {
  const foreignKeys = sqlite.pragma("foreign_keys", { simple: true }) === 1;
  if (foreignKeys) sqlite.pragma("foreign_keys = OFF");
  try {
    migrate(drizzle(sqlite), {
      migrationsFolder: fileURLToPath(new URL("../../drizzle/", import.meta.url)),
    });
  } finally {
    if (foreignKeys) sqlite.pragma("foreign_keys = ON");
  }
  sqlite.exec("DROP TABLE IF EXISTS legacy_environment_workspaces");
  const violations = sqlite.pragma("foreign_key_check") as unknown[];
  if (violations.length > 0)
    throw new Error(`Database migration left ${violations.length} foreign key violation(s).`);
}
