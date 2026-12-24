import { Effect, Schema } from "effect";

import { CoercedNumber } from "./schema.js";

export type Page<T> = {
  rows: T[];
  offset: number;
  /** Every row, not only those on this page. */
  total: number;
  /** Where the next page starts; missing on the last page. */
  nextOffset?: number;
};

export function pageOf<T>(all: readonly T[], offset: number, size: number): Page<T> {
  const end = offset + size;

  return {
    rows: all.slice(offset, end),
    offset,
    total: all.length,
    nextOffset: end < all.length ? end : undefined,
  };
}

/** The page's position for structured results. A result that holds every row stays as it was. */
export function pagePosition<T>({ rows, total, nextOffset }: Page<T>) {
  return rows.length < total ? { total, nextOffset } : {};
}

/** Tells the caller that rows are missing from the text, or nothing when all are there. */
export function pageNote<T>(page: Page<T>, noun: string, offsetInput: string): string[] {
  if (page.nextOffset !== undefined) {
    return [
      `Showing ${page.rows.length} of ${page.total} ${noun}. More: ${offsetInput}=${page.nextOffset}`,
    ];
  }

  if (page.rows.length === page.total) {
    return [];
  }

  return [
    page.rows.length === 0
      ? `No more ${noun}; there are ${page.total}.`
      : `Showing the last ${page.rows.length} of ${page.total} ${noun}.`,
  ];
}

export function offsetSchema(description: string) {
  return CoercedNumber.check(Schema.isInt())
    .check(Schema.isGreaterThanOrEqualTo(0))
    .pipe(Schema.withDecodingDefaultType(Effect.succeed(0)))
    .pipe(Schema.annotateEncoded({ description }));
}
