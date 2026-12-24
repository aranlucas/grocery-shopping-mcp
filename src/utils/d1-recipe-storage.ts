import { and, desc, eq, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { d1Query, type ShoppingDatabase } from "../db/effect-d1.js";
import { householdMembers, households, recipes } from "../db/schema.js";
import {
  recipeContentSchema,
  type NewRecipe,
  type Recipe,
  type RecipeEdit,
  type RecipeSummary,
} from "../domain/recipe.js";
import { forbiddenError, notFoundError, versionConflictError } from "../errors.js";
import { householdAccess, noHousehold } from "./household-access.js";

const decodeTags = Schema.decodeUnknownSync(Schema.fromJsonString(recipeContentSchema.fields.tags));

function recipeFromRow(row: typeof recipes.$inferSelect): Recipe {
  const { content, userId: _userId, ...record } = row;

  return { ...record, ...content };
}

/** Recipes one signed-in shopper may see and change: their own, and their households'. */
export function createD1RecipeStore(db: ShoppingDatabase, userId: string) {
  const access = householdAccess(db, userId);
  const usable = (recipeId: string) => and(eq(recipes.id, recipeId), access.canUse(recipes));

  const read = (recipeId: string) => db.select().from(recipes).where(usable(recipeId)).get();

  const isMember = (householdId: string) =>
    Effect.map(
      db
        .select({ id: householdMembers.memberId })
        .from(householdMembers)
        .where(access.membership(householdId))
        .get(),
      Boolean,
    );

  const create = ({ title, householdId, ...content }: NewRecipe) =>
    Effect.gen(function* () {
      const id = `recipe_${crypto.randomUUID().replaceAll("-", "")}`;
      const now = new Date().toISOString();

      const record = {
        id,
        title,
        status: "active" as const,
        version: 1,
        createdAt: now,
        updatedAt: now,
        householdId: householdId ?? null,
      };

      if (householdId === undefined) {
        yield* db
          .insert(recipes)
          .values({ ...record, userId, content })
          .run();

        return { ...record, ...content };
      }

      // The membership row is the source, so a non-member inserts nothing.
      const inserted = yield* db
        .insert(recipes)
        .select(
          db
            .select({
              id: sql<string>`${id}`.as("id"),
              userId: householdMembers.userId,
              householdId: householdMembers.householdId,
              title: sql<string>`${title}`.as("title"),
              content: sql<typeof content>`${JSON.stringify(content)}`.as("content_json"),
              status: sql<"active">`'active'`.as("status"),
              version: sql<number>`1`.as("version"),
              createdAt: sql<string>`${now}`.as("created_at"),
              updatedAt: sql<string>`${now}`.as("updated_at"),
            })
            .from(householdMembers)
            .where(access.membership(householdId)),
        )
        .run();

      return inserted.meta.changes === 1
        ? { ...record, ...content }
        : yield* Effect.fail(noHousehold(householdId));
    });

  const edit = (recipeId: string, expectedVersion: number, changes: RecipeEdit) =>
    Effect.gen(function* () {
      const row = yield* read(recipeId);

      if (!row) {
        return yield* Effect.fail(
          notFoundError(`No recipe ${recipeId}. Call get_recipes for the saved ones.`),
        );
      }

      const { title, status, householdId, ...content } = changes;
      const { description, servings, notes, ingredients, steps, tags } = row.content;

      const next = {
        title: title ?? row.title,
        status: status ?? row.status,
        householdId: householdId === undefined ? row.householdId : householdId,
        content: {
          description: content.description ?? description,
          servings: content.servings ?? servings,
          notes: content.notes ?? notes,
          ingredients: content.ingredients ?? ingredients,
          steps: content.steps ?? steps,
          tags: content.tags ?? tags,
        },
      };

      const moves = next.householdId !== row.householdId;

      if (moves && next.householdId !== null && !(yield* isMember(next.householdId))) {
        return yield* Effect.fail(noHousehold(next.householdId));
      }

      const updatedAt = new Date().toISOString();

      const updated = yield* db
        .update(recipes)
        .set({
          ...next,
          // A personal recipe belongs to whoever took it.
          ...(moves && next.householdId === null && { userId }),
          updatedAt,
          version: sql`${recipes.version} + 1`,
        })
        .where(
          and(
            usable(recipeId),
            moves ? access.canTakeAway(recipes) : undefined,
            moves ? access.canMoveTo(next.householdId) : undefined,
            eq(recipes.version, expectedVersion),
          ),
        )
        .run();

      if (updated.meta.changes === 1) {
        return recipeFromRow({ ...row, ...next, updatedAt, version: expectedVersion + 1 });
      }

      const current = yield* read(recipeId);

      return yield* Effect.fail(
        current?.version === expectedVersion
          ? forbiddenError(
              "Only the person who saved this recipe or an owner of its household can move it. Nothing was changed.",
            )
          : versionConflictError(
              `This recipe changed after version ${expectedVersion}; nothing was saved. Read get_recipes with its recipeId, then retry with its version.`,
            ),
      );
    });

  const list = (includeArchived: boolean) =>
    db
      .select({
        id: recipes.id,
        title: recipes.title,
        description: sql<string>`json_extract(${recipes.content}, '$.description')`,
        servings: sql<string>`json_extract(${recipes.content}, '$.servings')`,
        tags: sql`json_extract(${recipes.content}, '$.tags')`.mapWith(decodeTags),
        ingredientCount: sql<number>`json_array_length(${recipes.content}, '$.ingredients')`,
        version: recipes.version,
        createdAt: recipes.createdAt,
        updatedAt: recipes.updatedAt,
        status: recipes.status,
        householdId: recipes.householdId,
        householdName: households.name,
      })
      .from(recipes)
      .leftJoin(households, eq(households.id, recipes.householdId))
      .where(
        and(access.canUse(recipes), includeArchived ? undefined : eq(recipes.status, "active")),
      )
      .orderBy(desc(recipes.updatedAt), desc(recipes.id))
      .all();

  return {
    create: (recipe: NewRecipe) => d1Query(create(recipe)),
    get: (recipeId: string) =>
      d1Query(Effect.map(read(recipeId), (row) => (row ? recipeFromRow(row) : null))),
    /** Newest change first. */
    list: ({ includeArchived = false } = {}) =>
      d1Query(Effect.map(list(includeArchived), (rows): RecipeSummary[] => rows)),
    /** Saves only if the recipe is still at `expectedVersion`. */
    edit: (recipeId: string, expectedVersion: number, changes: RecipeEdit) =>
      d1Query(edit(recipeId, expectedVersion, changes)),
  };
}

export type RecipeStore = ReturnType<typeof createD1RecipeStore>;
