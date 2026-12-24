import * as D1Client from "@effect/sql-d1/D1Client";
import { getTableColumns, type InferSelectModel, type Query, type SQL } from "drizzle-orm";
import { CodecsCollection } from "drizzle-orm/codecs";
import { effectD1Codecs, makeWithDefaults } from "drizzle-orm/effect-d1";
import type { SQLiteTable, SQLiteColumn } from "drizzle-orm/sqlite-core";
import { resolveSQLiteTypeAlias } from "drizzle-orm/sqlite-core/codecs";
import { makeDefaultQueryMapper } from "drizzle-orm/utils";
import { Effect, Layer, type Schema } from "effect";
import { isSqlError } from "effect/sql/SqlError";

export type ShoppingDatabase = Effect.Success<ReturnType<typeof makeWithDefaults>>;

export type BatchQuery = { toSQL(): Query };

/** Acquire one Drizzle client in the current request scope. */
export const makeShoppingDatabase = Effect.fnUntraced(function* (binding: D1Database) {
  // The Worker binding and the driver's type refer to the same runtime D1 database.
  // oxlint-disable-next-line typescript/no-unsafe-class-instance-assignment
  const services = yield* Layer.build(D1Client.layer({ db: binding }));

  return yield* makeWithDefaults({}).pipe(Effect.provideContext(services));
});

/** Surface the D1 driver's message (for example a constraint name) on a SQL failure. */
export function d1Query<A, E>(query: Effect.Effect<A, E>): Effect.Effect<A, E | Error> {
  return Effect.mapError(query, (error) => {
    if (isSqlError(error) && error.reason.cause instanceof Error) {
      return new Error(`${error.message}: ${error.reason.cause.message}`, { cause: error });
    }

    return error;
  });
}

export function batchStatement(db: ShoppingDatabase, query: BatchQuery) {
  const compiled = query.toSQL();

  return db.$client.unsafe<Schema.JsonObject>(compiled.sql, compiled.params);
}

const batchCodecs = new CodecsCollection(resolveSQLiteTypeAlias, effectD1Codecs);

/** Prepare a table snapshot for an atomic batch using Drizzle's default row mapper. */
export function batchSelect<T extends SQLiteTable>(
  db: ShoppingDatabase,
  table: T,
  where: SQL | undefined,
  ...orderBy: SQLiteColumn[]
) {
  const selection = getTableColumns(table);

  const statement = batchStatement(
    db,
    db
      .select()
      .from<SQLiteTable>(table)
      .where(where)
      .orderBy(...orderBy),
  );

  const columns = Object.entries(selection).map(([key, field]) => ({
    path: [key],
    field,
    fieldType: "Column" as const,
    codec: batchCodecs.get(field, "normalize"),
  }));

  const mapRows = makeDefaultQueryMapper<InferSelectModel<T>[]>(columns, undefined);

  return {
    statement,
    // D1 returns named fields. Drizzle's mapper expects values in SELECT order.
    mapRows: (rows: ReadonlyArray<Schema.JsonObject>) =>
      mapRows(rows.map((row) => columns.map(({ field }) => row[field.name]))),
  };
}
