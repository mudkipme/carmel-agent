import { eq, type SQL, type SQLWrapper } from "drizzle-orm";
import type { SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import { db } from "../db/index.ts";

type TableWithId = SQLiteTable & { id: SQLiteColumn };

export function findOne<T extends SQLiteTable>(table: T, where: SQL | undefined) {
  return db.select().from(table).where(where).get() as T["$inferSelect"] | undefined;
}

export function byId<T extends TableWithId>(table: T, id: string) {
  return findOne(table, eq(table.id, id));
}

export function findAll<T extends SQLiteTable>(
  table: T,
  where?: SQL,
  ...orderBy: (SQLiteColumn | SQL)[]
) {
  const base = db.select().from(table);
  const filtered = where ? base.where(where) : base;
  return (orderBy.length ? filtered.orderBy(...orderBy) : filtered).all() as T["$inferSelect"][];
}

export function updateRows<T extends SQLiteTable>(
  table: T,
  values: { [K in keyof T["$inferInsert"]]?: T["$inferInsert"][K] | SQL },
  where: SQL | undefined,
) {
  return db
    .update(table)
    .set(values as never)
    .where(where)
    .run();
}

export function deleteRows<T extends SQLiteTable>(table: T, where: SQL | undefined) {
  return db.delete(table).where(where).run();
}

export function insertRow<T extends SQLiteTable>(
  table: T,
  values: T["$inferInsert"],
  ignoreConflict = false,
) {
  const q = db.insert(table).values(values as never);
  return (ignoreConflict ? q.onConflictDoNothing() : q).run();
}

export function columnValues<T extends SQLiteTable, C extends SQLiteColumn>(
  table: T,
  column: C,
  where?: SQLWrapper,
) {
  const base = db.select({ value: column }).from(table);
  return (where ? base.where(where as SQL) : base).all().map((r) => r.value as C["_"]["data"]);
}
