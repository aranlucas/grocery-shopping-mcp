import { Effect, Schema, SchemaTransformation } from "effect";

import { uniqueTags, type Recipe, type RecipeSummary } from "../domain/recipe.js";
import { expectedVersionSchema } from "../domain/shopping-schemas.js";
import { notFoundError } from "../errors.js";
import type { RecipeStore } from "../utils/d1-recipe-storage.js";
import { registerEffectAppTool, type McpRegistration } from "../utils/effect-mcp.js";
import { getProps } from "../utils/request-identity.js";
import { storage } from "../utils/result.js";
import { coercedBooleanSchema } from "./schemas.js";

const idSchema = Schema.Trim.check(Schema.isMinLength(1));

const line = (max: number) =>
  Schema.Trim.check(Schema.isMinLength(1)).check(Schema.isMaxLength(max));

const freeText = (max: number) => Schema.Trim.check(Schema.isMaxLength(max));

/** Models often send amounts as numbers. */
const amount = Schema.Union([Schema.String, Schema.Finite]).pipe(
  Schema.decodeTo(
    freeText(100),
    SchemaTransformation.transform<string, string | number>({
      decode: String,
      encode: (value) => value,
    }),
  ),
);

const blank = Effect.succeed("");

const ingredientSchema = Schema.Struct({
  name: line(500),
  quantity: amount.pipe(Schema.withDecodingDefaultType(blank)),
  unit: freeText(100).pipe(Schema.withDecodingDefaultType(blank)),
  note: freeText(1000).pipe(Schema.withDecodingDefaultType(blank)),
});

export const getRecipesInputSchema = Schema.Struct({
  recipeId: Schema.optional(idSchema),
  includeArchived: Schema.optional(coercedBooleanSchema),
});

export const saveRecipeInputSchema = Schema.Struct({
  recipeId: Schema.optional(idSchema).pipe(
    Schema.annotateEncoded({ description: "Recipe to change; omit to save a new one" }),
  ),
  expectedVersion: Schema.optional(expectedVersionSchema).pipe(
    Schema.annotateEncoded({ description: "Required with recipeId: the `version` you last read" }),
  ),
  title: Schema.optional(line(200)),
  description: Schema.optional(freeText(4000)),
  servings: Schema.optional(amount),
  notes: Schema.optional(freeText(10_000)),
  ingredients: Schema.optional(
    Schema.mutable(Schema.Array(ingredientSchema))
      .check(Schema.isMinLength(1))
      .check(Schema.isMaxLength(200)),
  ),
  steps: Schema.optional(
    Schema.mutable(Schema.Array(line(10_000)))
      .check(Schema.isMinLength(1))
      .check(Schema.isMaxLength(100)),
  ),
  tags: Schema.optional(Schema.mutable(Schema.Array(line(100))).check(Schema.isMaxLength(30))),
  householdId: Schema.optional(Schema.NullOr(idSchema)).pipe(
    Schema.annotateEncoded({ description: "Share with this household; null makes it personal" }),
  ),
  status: Schema.optional(Schema.Literals(["active", "archived"])).pipe(
    Schema.annotateEncoded({ description: "archived hides the recipe; active restores it" }),
  ),
}).check(
  Schema.makeFilter(({ recipeId, expectedVersion, ...fields }) => {
    if (recipeId === undefined) {
      return (
        (expectedVersion === undefined &&
          fields.status === undefined &&
          fields.title !== undefined &&
          fields.ingredients !== undefined &&
          fields.steps !== undefined) ||
        "A new recipe needs title, ingredients and steps. To change a saved one, pass its recipeId and expectedVersion."
      );
    }

    return (
      (expectedVersion !== undefined &&
        Object.values(fields).some((value) => value !== undefined)) ||
      "To change a recipe, pass expectedVersion (its version from get_recipes) and at least one field."
    );
  }),
);

function describeRecipe(recipe: Recipe): string {
  const details = [
    `recipeId=${recipe.id}`,
    `version=${recipe.version}`,
    ...(recipe.householdId ? [`shared with householdId=${recipe.householdId}`] : []),
    ...(recipe.status === "archived" ? ["archived"] : []),
  ];

  const ingredients = recipe.ingredients.map(
    ({ name, quantity, unit, note }) =>
      `- ${[quantity, unit, name].filter(Boolean).join(" ")}${note ? ` (${note})` : ""}`,
  );

  return [
    `"${recipe.title}" (${details.join(", ")})`,
    recipe.description,
    recipe.servings && `Serves: ${recipe.servings}`,
    recipe.tags.length > 0 && `Tags: ${recipe.tags.join(", ")}`,
    `Ingredients:\n${ingredients.join("\n")}`,
    `Steps:\n${recipe.steps.map((step, index) => `${index + 1}. ${step}`).join("\n")}`,
    recipe.notes && `Notes: ${recipe.notes}`,
  ]
    .filter(Boolean)
    .join("\n");
}

function describeSummary(recipe: RecipeSummary): string {
  const details = [
    `${recipe.ingredientCount} ingredients`,
    ...(recipe.householdName === null ? [] : [`shared with "${recipe.householdName}"`]),
    ...(recipe.status === "archived" ? ["archived"] : []),
  ];

  return `- recipeId=${recipe.id} "${recipe.title}" (${details.join(", ")})`;
}

const recipeResult = (recipe: Recipe, text: string) => ({
  content: [{ type: "text" as const, text }],
  structuredContent: { recipe },
});

export function registerRecipeTools(server: McpRegistration, recipes: RecipeStore): void {
  registerEffectAppTool(
    server,
    "get_recipes",
    {
      title: "Get Recipes",
      description:
        "With recipeId, reads one saved recipe in full. Without it, lists the shopper's personal and household recipes; archived ones only with includeArchived.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: getRecipesInputSchema,
    },
    ({ recipeId, includeArchived }) =>
      Effect.gen(function* () {
        yield* getProps;

        if (recipeId !== undefined) {
          const recipe = yield* recipes.get(recipeId).pipe(storage("read recipe"));

          return recipe
            ? recipeResult(recipe, describeRecipe(recipe))
            : yield* Effect.fail(
                notFoundError(`No recipe ${recipeId}. Call get_recipes with no recipeId.`),
              );
        }

        const saved = yield* recipes.list({ includeArchived }).pipe(storage("read recipes"));

        return {
          content: [
            {
              type: "text" as const,
              text:
                saved.length > 0
                  ? `${saved.length} recipe(s).\n${saved.map(describeSummary).join("\n")}`
                  : "No saved recipes. Save one with save_recipe.",
            },
          ],
          structuredContent: { recipes: saved },
        };
      }),
  );

  registerEffectAppTool(
    server,
    "save_recipe",
    {
      title: "Save Recipe",
      description:
        "Saves a new recipe, or changes one when given recipeId and expectedVersion: edit, rename, archive, restore or share it. Only the fields you pass change; ingredients, steps and tags are each replaced whole. To plan or buy meals, use create_meal_plan or create_shopping_list.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
      inputSchema: saveRecipeInputSchema,
    },
    ({ recipeId, expectedVersion, tags, householdId, ...fields }) =>
      Effect.gen(function* () {
        yield* getProps;
        const cleanTags = tags && uniqueTags(tags);

        if (recipeId !== undefined && expectedVersion !== undefined) {
          const recipe = yield* recipes
            .edit(recipeId, expectedVersion, { ...fields, tags: cleanTags, householdId })
            .pipe(storage("save recipe"));

          return recipeResult(recipe, `Saved. ${describeRecipe(recipe)}`);
        }

        const { status: _status, title = "", ingredients = [], steps = [], ...rest } = fields;

        const recipe = yield* recipes
          .create({
            title,
            description: rest.description ?? "",
            servings: rest.servings ?? "",
            notes: rest.notes ?? "",
            ingredients,
            steps,
            tags: cleanTags ?? [],
            householdId: householdId ?? undefined,
          })
          .pipe(storage("save recipe"));

        return recipeResult(recipe, `Saved. ${describeRecipe(recipe)}`);
      }),
  );
}
