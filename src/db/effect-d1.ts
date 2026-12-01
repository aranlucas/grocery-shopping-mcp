import * as D1Client from "@effect/sql-d1/D1Client";
import { getTableColumns, is, type Query, type Table, type InferSelectModel } from "drizzle-orm";
import { makeWithDefaults } from "drizzle-orm/effect-d1";
import { SQLiteTextJson } from "drizzle-orm/sqlite-core";
import { Effect, Predicate, Schema } from "effect";
import { isSqlError } from "effect/sql/SqlError";

export type ShoppingDatabase = Effect.Success<ReturnType<typeof makeWithDefaults>>;

export type BatchQuery = { toSQL(): Query };

export function runD1<A, E>(
  binding: D1Database,
  use: (db: ShoppingDatabase) => Effect.Effect<A, E>,
): Promise<A> {
  return Effect.runPromise(
    Effect.flatMap(makeWithDefaults({}), use).pipe(
      Effect.provide(D1Client.layer({ db: binding })),
      Effect.mapError((error) => {
        if (isSqlError(error) && error.reason.cause instanceof Error) {
          return new Error(`${error.message}: ${error.reason.cause.message}`, { cause: error });
        }

        return error;
      }),
    ),
  );
}

export function batchStatement(db: ShoppingDatabase, query: BatchQuery) {
  const compiled = query.toSQL();

  return db.$client.unsafe<Schema.JsonObject>(compiled.sql, compiled.params);
}

/** Restore Drizzle's column names and codecs after the D1 driver's raw atomic batch. */
export function decodeBatchRows<T extends Table>(
  table: T,
  rows: ReadonlyArray<Schema.JsonObject>,
): InferSelectModel<T>[] {
  const columns = Object.entries(getTableColumns(table));

  return rows.map((row) => {
    const values = Object.fromEntries(
      columns.map(([key, column]) => {
        const value = row[column.name];

        const normalized =
          is(column, SQLiteTextJson) && Predicate.isString(value)
            ? Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))(value)
            : value;

        return [key, normalized === null ? null : column.mapFromDriverValue(normalized)];
      }),
    );

    // SAFETY: The batch query selects every column from this table in its original D1 form.
    return values as InferSelectModel<T>;
  });
}
