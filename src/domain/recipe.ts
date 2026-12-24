import { Schema } from "effect";

const text = Schema.String;

/** Amounts stay as written ("1 1/2", "to taste"): a recipe is kept, not calculated. */
const recipeIngredientSchema = Schema.Struct({
  name: text,
  quantity: text,
  unit: text,
  note: text,
});

export const recipeContentSchema = Schema.Struct({
  description: text,
  servings: text,
  notes: text,
  ingredients: Schema.mutable(Schema.Array(recipeIngredientSchema)),
  steps: Schema.mutable(Schema.Array(text)),
  tags: Schema.mutable(Schema.Array(text)),
});

export type RecipeContent = (typeof recipeContentSchema)["Type"];

export type RecipeStatus = "active" | "archived";

type RecipeRecord = {
  id: string;
  title: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  status: RecipeStatus;
  /** Null for a personal recipe; otherwise every member of the household shares it. */
  householdId: string | null;
};

export type Recipe = RecipeRecord & RecipeContent;

/** A recipe without its ingredients, steps and notes, for finding one in a listing. */
export type RecipeSummary = RecipeRecord &
  Pick<RecipeContent, "description" | "servings" | "tags"> & {
    ingredientCount: number;
    householdName: string | null;
  };

export type NewRecipe = Pick<Recipe, "title"> & RecipeContent & { householdId?: string };

/** Only the fields given change; a list field is replaced whole. */
export type RecipeEdit = Partial<Pick<Recipe, "title" | "status" | "householdId"> & RecipeContent>;

/** Keeps the first spelling of each tag. */
export function uniqueTags(tags: string[]): string[] {
  const keys = tags.map((tag) => tag.toLowerCase());

  return tags.filter((_, index) => keys.indexOf(keys[index]) === index);
}
