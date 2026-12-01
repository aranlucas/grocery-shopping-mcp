import { and, desc, eq, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { batchSelect, batchStatement, runD1Query, type ShoppingDatabase } from "../db/effect-d1.js";

import { mealPlans, shoppingLists } from "../db/schema.js";
import {
  applyMealPlanChange,
  mealPlanDraftSchema,
  mealPlanItems,
  mealPlanSchema,
  type MealPlan,
  type MealPlanChange,
  type MealPlanDraft,
} from "../domain/meal-plan.js";
import { AppErrorException, notFoundError, validationError } from "../errors.js";
import { newListItems } from "../domain/list-edit.js";

function planFromRow(row: typeof mealPlans.$inferSelect): MealPlan {
  return Schema.decodeUnknownSync(mealPlanSchema)({
    ...row.draft,
    id: row.id,
    version: row.version,
    status: row.status,
    shoppingListId: row.shoppingListId ?? undefined,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

function requireDraftVersion(plan: MealPlan, expectedVersion: number): void {
  if (plan.status !== "draft") {
    throw new AppErrorException(
      validationError("This plan is already prepared. Open its shopping list."),
    );
  }

  if (plan.version !== expectedVersion) {
    throw changedPlan();
  }
}

function changedPlan(): AppErrorException {
  return new AppErrorException(
    validationError("The meal plan changed. Reload it before reviewing or preparing it again."),
  );
}

/** Shopper-scoped plans, with optimistic edits and one transactional list preparation. */
export function createD1MealPlanStore(db: ShoppingDatabase, userId: string) {
  const owned = (id: string) => and(eq(mealPlans.id, id), eq(mealPlans.userId, userId));
  const select = (id: string) => db.select().from(mealPlans).where(owned(id));

  const get = (id: string) =>
    Effect.gen(function* () {
      const row = yield* select(id).get();

      if (!row) {
        throw new AppErrorException(notFoundError("No meal plan with that ID."));
      }

      return planFromRow(row);
    });

  const create = (input: MealPlanDraft) =>
    runD1Query(
      Effect.gen(function* () {
        const draft = Schema.decodeUnknownSync(mealPlanDraftSchema)(input);
        const id = `plan_${crypto.randomUUID().replaceAll("-", "")}`;
        const now = new Date().toISOString();
        yield* db
          .insert(mealPlans)
          .values({ id, userId, draft, createdAt: now, updatedAt: now })
          .run();

        return {
          ...draft,
          id,
          version: 1,
          status: "draft" as const,
          createdAt: now,
          updatedAt: now,
        };
      }),
    );

  const update = (id: string, expectedVersion: number, change: MealPlanChange) =>
    runD1Query(
      Effect.gen(function* () {
        const current = yield* get(id);
        requireDraftVersion(current, expectedVersion);
        const draft = applyMealPlanChange(current, change);

        const rows = yield* db
          .update(mealPlans)
          .set({
            draft,
            version: expectedVersion + 1,
            updatedAt: new Date().toISOString(),
          })
          .where(
            and(owned(id), eq(mealPlans.version, expectedVersion), eq(mealPlans.status, "draft")),
          )
          .returning()
          .all();

        const updated = rows[0];

        if (!updated) {
          throw changedPlan();
        }

        return planFromRow(updated);
      }),
    );

  const prepare = (id: string, expectedVersion: number) =>
    runD1Query(
      Effect.gen(function* () {
        const current = yield* get(id);

        // A lost response or concurrent prepare returns the original durable result.
        if (current.status === "prepared") {
          return current;
        }

        requireDraftVersion(current, expectedVersion);
        const items = newListItems(mealPlanItems(current));
        const listId = items.length ? `list_${crypto.randomUUID().replaceAll("-", "")}` : null;
        const now = new Date().toISOString();

        const claim = db
          .update(mealPlans)
          .set({
            status: "prepared",
            shoppingListId: listId,
            version: expectedVersion + 1,
            updatedAt: now,
          })
          .where(
            and(owned(id), eq(mealPlans.version, expectedVersion), eq(mealPlans.status, "draft")),
          );

        // D1 batches execute in one transaction. Only this claim's unique list ID can
        // insert a list; a concurrent edit/prepare inserts nothing. An insert failure
        // rolls back the claim too. Pantry-only plans deliberately create no list.
        const insert = db.insert(shoppingLists).select(
          db
            .select({
              id: sql<string>`${listId}`.as("id"),
              userId: sql<string>`${userId}`.as("user_id"),
              name: sql<string>`${current.name}`.as("name"),
              items: sql<typeof items>`${JSON.stringify(items)}`.as("items_json"),
              createdAt: sql<string>`${now}`.as("created_at"),
              updatedAt: sql<string>`${now}`.as("updated_at"),
              version: sql<number>`1`.as("version"),
              fulfillment: sql<
                NonNullable<typeof shoppingLists.$inferSelect.fulfillment>
              >`${JSON.stringify({ storeId: current.storeId, modality: current.modality })}`.as(
                "fulfillment_json",
              ),
            })
            .from(mealPlans)
            .where(
              and(
                owned(id),
                eq(mealPlans.shoppingListId, listId ?? ""),
                eq(mealPlans.status, "prepared"),
              ),
            ),
        );

        const readPlan = batchSelect(db, mealPlans, owned(id));

        const [, , rows] = yield* db.$client.batch([
          batchStatement(db, claim),
          batchStatement(db, insert),
          readPlan.statement,
        ]);

        const result = readPlan.mapRows(rows)[0];

        if (result?.status !== "prepared") {
          throw changedPlan();
        }

        return planFromRow(result);
      }),
    );

  const list = () =>
    runD1Query(
      db
        .select({
          id: mealPlans.id,
          name: sql<string>`json_extract(${mealPlans.draft}, '$.name')`,
          mealCount: sql<number>`json_array_length(${mealPlans.draft}, '$.meals')`,
          status: mealPlans.status,
          updatedAt: mealPlans.updatedAt,
        })
        .from(mealPlans)
        .where(eq(mealPlans.userId, userId))
        .orderBy(desc(mealPlans.updatedAt))
        .limit(50)
        .all(),
    );

  return {
    create,
    get: (id: string) => runD1Query(get(id)),
    update,
    prepare,
    list,
  };
}

export type MealPlanStore = ReturnType<typeof createD1MealPlanStore>;
