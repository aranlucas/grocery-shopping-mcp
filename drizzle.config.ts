import { defineConfig } from "drizzle-kit";

export default defineConfig({
  schema: "./src/db/schema.ts",
  // Keep published SQL filenames at the root for the D1 migration ledger.
  // Drizzle v1 stores snapshots and newly generated SQL in dated subdirectories.
  out: "./migrations",
  dialect: "sqlite",
});
