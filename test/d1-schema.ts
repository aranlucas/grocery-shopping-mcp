import { applyD1Migrations, env } from "cloudflare:test";

const migrations = import.meta.glob<string>(
  ["../migrations/*.sql", "../migrations/*/migration.sql"],
  { eager: true, import: "default", query: "?raw" },
);

/** Apply the same names, SQL, and ordering as the production D1 command. */
export async function ensureShoppingSchema(): Promise<void> {
  await applyD1Migrations(
    env.SHOPPING_DB,
    Object.entries(migrations)
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([path, sql]) => ({
        name: path.slice("../migrations/".length),
        queries: sql
          .split("--> statement-breakpoint")
          .map((statement) => statement.trim())
          .filter(Boolean),
      })),
  );
}
