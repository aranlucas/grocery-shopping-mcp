import { strictStruct } from "../utils/schema.js";
import { Result, Schema, Effect } from "effect";
import { storeIdSchema, upcSchema } from "./shopping-schemas.js";
import type { ShoppingListItem } from "./shopping.js";

const nameSchema = Schema.Trim.check(Schema.isMinLength(1)).check(Schema.isMaxLength(200));
const idSchema = Schema.Trim.check(Schema.isMinLength(1)).check(Schema.isMaxLength(200));
const keySchema = Schema.Trim.check(Schema.isMinLength(1)).check(Schema.isMaxLength(2048));

const servingsSchema = Schema.Finite.check(Schema.isInt())
  .check(Schema.isGreaterThanOrEqualTo(1))
  .check(Schema.isLessThanOrEqualTo(50));

const allocationSchema = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
const choiceSchema = Schema.Literals(["buy", "pantry", "exclude"]);
const modalitySchema = Schema.Literals(["PICKUP", "DELIVERY"]);
const reasonSchema = Schema.Trim.check(Schema.isMinLength(1)).check(Schema.isMaxLength(1000));

const productSchema = Schema.Struct({
  upc: upcSchema,
  productName: nameSchema,
  packages: Schema.Finite.check(Schema.isInt())
    .check(Schema.isGreaterThanOrEqualTo(1))
    .check(Schema.isLessThanOrEqualTo(999)),
  price: Schema.optional(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
});

export const mealSchema = Schema.Struct({
  id: idSchema,
  name: nameSchema,
  baseServings: servingsSchema,
  servings: servingsSchema,
  ingredients: Schema.mutable(
    Schema.Array(
      Schema.Struct({
        name: nameSchema,
        quantity: Schema.Finite.check(Schema.isGreaterThan(0)).check(
          Schema.isLessThanOrEqualTo(1_000_000),
        ),
        unit: Schema.Trim.check(Schema.isMinLength(1)).check(Schema.isMaxLength(80)),
      }),
    ),
  ).check(Schema.isMaxLength(40)),
});

export type Meal = (typeof mealSchema)["Type"];

const decisionFieldsSchema = Schema.Struct({
  key: keySchema,
  requiredQuantity: Schema.Finite.check(Schema.isGreaterThan(0)),
  pantryQuantity: allocationSchema,
  choice: choiceSchema,
  product: Schema.optional(productSchema),
  storeId: Schema.optional(storeIdSchema),
  reason: Schema.optional(reasonSchema),
});

type DecisionFields = (typeof decisionFieldsSchema)["Type"];

/** Significant digits remove floating-point noise without decimal-place rounding. */
function preciseQuantity(quantity: number): number {
  return Number(quantity.toPrecision(15));
}

function buyDecisionIssue(decision: DecisionFields): string | undefined {
  if (!decision.product) {
    return "Choose a product and an explicit package count before buying.";
  }

  if (!decision.storeId) {
    return "A buy decision must record its reviewed store.";
  }

  if (preciseQuantity(decision.pantryQuantity) >= preciseQuantity(decision.requiredQuantity)) {
    return "A buy decision must have a positive quantity remaining.";
  }
}

const decisionIssues = {
  buy: buyDecisionIssue,
  pantry: (decision: DecisionFields) =>
    preciseQuantity(decision.pantryQuantity) === preciseQuantity(decision.requiredQuantity)
      ? undefined
      : "A pantry decision must cover the full required quantity.",
  exclude: (decision: DecisionFields) =>
    decision.reason ? undefined : "Excluding an ingredient requires an explicit reason.",
};

export const mealPlanDecisionSchema = decisionFieldsSchema.check(
  Schema.makeFilter((decision) => {
    if (preciseQuantity(decision.pantryQuantity) > preciseQuantity(decision.requiredQuantity)) {
      return {
        path: ["pantryQuantity"],
        issue: "Pantry allocation cannot exceed the required quantity.",
      };
    }

    return decisionIssues[decision.choice](decision);
  }),
);

export type MealPlanDecision = (typeof mealPlanDecisionSchema)["Type"];

export const mealPlanDraftSchema = Schema.Struct({
  name: nameSchema,
  storeId: storeIdSchema,
  modality: modalitySchema,
  meals: Schema.mutable(Schema.Array(mealSchema))
    .check(Schema.isMinLength(1))
    .check(Schema.isMaxLength(7))
    .check(
      Schema.makeFilter(
        (meals) =>
          new Set(meals.map((meal) => meal.id)).size === meals.length ||
          "Meal IDs must be unique within a plan.",
      ),
    ),
  decisions: Schema.mutable(Schema.Array(mealPlanDecisionSchema))
    .check(Schema.isMaxLength(7 * 40))
    .check(
      Schema.makeFilter(
        (decisions) =>
          new Set(decisions.map((decision) => decision.key)).size === decisions.length ||
          "An ingredient can have only one review decision.",
      ),
    )
    .pipe(Schema.withDecodingDefaultType(Effect.sync(() => []))),
});

export type MealPlanDraft = (typeof mealPlanDraftSchema)["Type"];

export const mealPlanSchema = Schema.Struct({
  ...mealPlanDraftSchema.fields,
  id: idSchema,
  version: Schema.Finite.check(Schema.isInt()).check(Schema.isGreaterThan(0)),
  status: Schema.Literals(["draft", "prepared"]),
  shoppingListId: Schema.optional(idSchema),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});

export type MealPlan = (typeof mealPlanSchema)["Type"];

export const mealPlanChangeSchema = Schema.Union([
  strictStruct({
    type: Schema.Literal("set_servings"),
    mealId: idSchema,
    servings: servingsSchema,
  }),
  strictStruct({ type: Schema.Literal("replace_meal"), meal: mealSchema }),
  strictStruct({ type: Schema.Literal("add_meal"), meal: mealSchema }),
  strictStruct({ type: Schema.Literal("remove_meal"), mealId: idSchema }),
  strictStruct({
    type: Schema.Literal("set_store"),
    storeId: storeIdSchema,
    modality: Schema.optional(modalitySchema),
  }),
  strictStruct({
    type: Schema.Literal("review_ingredient"),
    key: keySchema,
    pantryQuantity: allocationSchema.pipe(Schema.withDecodingDefaultType(Effect.sync(() => 0))),
    choice: choiceSchema,
    product: Schema.optional(productSchema),
    reason: Schema.optional(reasonSchema),
  }),
]);

export type MealPlanChange = (typeof mealPlanChangeSchema)["Type"];

type ReviewIngredientChange = Extract<MealPlanChange, { type: "review_ingredient" }>;

export interface MealPlanIngredient {
  key: string;
  name: string;
  unit: string;
  requiredQuantity: number;
  pantryQuantity: number;
  remainingQuantity: number;
  state: "unresolved" | "ready" | "pantry" | "excluded" | "stale";
  sources: Array<{ mealId: string; mealName: string; quantity: number }>;
  decision?: MealPlanDecision;
}

export class MealPlanValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MealPlanValidationError";
  }
}

function parseDomain<Output, Input>(schema: Schema.Codec<Output, Input>, input: Input): Output {
  const result = Schema.decodeUnknownResult(schema)(input);

  if (!Result.isSuccess(result)) {
    throw new MealPlanValidationError(result.failure.message);
  }

  return result.success;
}

function ingredientKey({ name, unit }: Meal["ingredients"][number]): string {
  return JSON.stringify([name.toLowerCase(), unit.toLowerCase()]);
}

function addIngredient(
  ingredients: Map<string, MealPlanIngredient>,
  meal: Meal,
  ingredient: Meal["ingredients"][number],
): void {
  const key = ingredientKey(ingredient);

  // Even a subnormal positive input must not become a zero requirement when scaled down.
  const quantity = preciseQuantity(
    Math.max(Number.MIN_VALUE, (ingredient.quantity * meal.servings) / meal.baseServings),
  );

  const source = { mealId: meal.id, mealName: meal.name, quantity };
  const existing = ingredients.get(key);

  if (existing) {
    existing.requiredQuantity += quantity;
    existing.sources.push(source);

    return;
  }

  ingredients.set(key, {
    key,
    name: ingredient.name,
    unit: ingredient.unit,
    requiredQuantity: quantity,
    pantryQuantity: 0,
    remainingQuantity: quantity,
    state: "unresolved",
    sources: [source],
  });
}

function decisionIsStale(
  ingredient: MealPlanIngredient,
  decision: MealPlanDecision,
  storeId: string,
): boolean {
  return (
    ingredient.requiredQuantity !== preciseQuantity(decision.requiredQuantity) ||
    (decision.choice === "buy" && decision.storeId !== storeId)
  );
}

const reviewedStates = { buy: "ready", pantry: "pantry", exclude: "excluded" } as const;

function reviewedIngredient(
  ingredient: MealPlanIngredient,
  decision: MealPlanDecision | undefined,
  storeId: string,
): MealPlanIngredient {
  const requiredQuantity = preciseQuantity(ingredient.requiredQuantity);
  const current = { ...ingredient, requiredQuantity, remainingQuantity: requiredQuantity };

  if (!decision) {
    return current;
  }

  // Stale allocations remain in the visible suggestion, not in the current allocation.
  if (decisionIsStale(current, decision, storeId)) {
    return { ...current, state: "stale", decision };
  }

  const pantryQuantity = preciseQuantity(decision.pantryQuantity);

  return {
    ...current,
    pantryQuantity,
    remainingQuantity: preciseQuantity(Math.max(0, requiredQuantity - pantryQuantity)),
    state: reviewedStates[decision.choice],
    decision,
  };
}

export function aggregateMealPlan(draft: MealPlanDraft) {
  const current = parseDomain(mealPlanDraftSchema, draft);
  const requirements = new Map<string, MealPlanIngredient>();

  for (const meal of current.meals) {
    for (const ingredient of meal.ingredients) {
      addIngredient(requirements, meal, ingredient);
    }
  }

  const decisions = new Map(current.decisions.map((decision) => [decision.key, decision]));

  const ingredients = [...requirements.values()].map((ingredient) =>
    reviewedIngredient(ingredient, decisions.get(ingredient.key), current.storeId),
  );

  const unresolvedCount = ingredients.filter(
    (ingredient) => ingredient.state === "unresolved" || ingredient.state === "stale",
  ).length;

  return { ingredients, unresolvedCount, ready: unresolvedCount === 0 };
}

function requireMeal(meals: Meal[], id: string): void {
  if (!meals.some((meal) => meal.id === id)) {
    throw new MealPlanValidationError("The meal to change is not in this plan.");
  }
}

function reviewIngredient(draft: MealPlanDraft, change: ReviewIngredientChange): MealPlanDraft {
  const ingredient = aggregateMealPlan(draft).ingredients.find((item) => item.key === change.key);

  if (!ingredient) {
    throw new MealPlanValidationError("The ingredient to review is not in this plan.");
  }

  const decision = parseDomain(mealPlanDecisionSchema, {
    key: ingredient.key,
    requiredQuantity: ingredient.requiredQuantity,
    pantryQuantity: change.pantryQuantity,
    choice: change.choice,
    product: change.product,
    reason: change.reason,
    storeId: change.choice === "buy" ? draft.storeId : undefined,
  });

  return {
    ...draft,
    decisions: [...draft.decisions.filter((item) => item.key !== change.key), decision],
  };
}

function changeDraft(draft: MealPlanDraft, change: MealPlanChange): MealPlanDraft {
  switch (change.type) {
    case "set_servings":
      requireMeal(draft.meals, change.mealId);

      return {
        ...draft,
        meals: draft.meals.map((meal) =>
          meal.id === change.mealId ? { ...meal, servings: change.servings } : meal,
        ),
      };
    case "replace_meal":
      requireMeal(draft.meals, change.meal.id);

      return {
        ...draft,
        meals: draft.meals.map((meal) => (meal.id === change.meal.id ? change.meal : meal)),
      };
    case "add_meal":
      return { ...draft, meals: [...draft.meals, change.meal] };
    case "remove_meal":
      requireMeal(draft.meals, change.mealId);

      return { ...draft, meals: draft.meals.filter((meal) => meal.id !== change.mealId) };
    case "set_store":
      return { ...draft, storeId: change.storeId, modality: change.modality ?? draft.modality };
    case "review_ingredient":
      return reviewIngredient(draft, change);
  }
}

/** Drops decisions for ingredients no meal needs, so one that returns is reviewed again. */
function withCurrentDecisions(draft: MealPlanDraft): MealPlanDraft {
  const needed = new Set(draft.meals.flatMap((meal) => meal.ingredients.map(ingredientKey)));

  return { ...draft, decisions: draft.decisions.filter(({ key }) => needed.has(key)) };
}

export function applyMealPlanChange(
  draft: MealPlanDraft,
  change: (typeof mealPlanChangeSchema)["Encoded"],
): MealPlanDraft {
  // Plans saved before removals dropped decisions may still hold some.
  const current = withCurrentDecisions(parseDomain(mealPlanDraftSchema, draft));
  const parsedChange = parseDomain(mealPlanChangeSchema, change);

  return parseDomain(mealPlanDraftSchema, withCurrentDecisions(changeDraft(current, parsedChange)));
}

function addPurchase(items: Map<string, ShoppingListItem>, decision: MealPlanDecision): void {
  const product = decision.product;

  if (!product) {
    throw new MealPlanValidationError("A buy decision must include a reviewed product.");
  }

  const existing = items.get(product.upc);

  if (!existing) {
    const item: ShoppingListItem = {
      upc: product.upc,
      productName: product.productName,
      quantity: product.packages,
    };

    if (product.price !== undefined) {
      item.price = product.price;
    }

    items.set(product.upc, item);

    return;
  }

  if (existing.productName !== product.productName) {
    throw new MealPlanValidationError(
      "Selections for the same UPC must use the same product name.",
    );
  }

  if (existing.quantity + product.packages > 999) {
    throw new MealPlanValidationError("Combined package quantities for a UPC cannot exceed 999.");
  }

  existing.quantity += product.packages;

  if (existing.price !== product.price) {
    delete existing.price;
  }
}

/**
 * Packages are shopper-selected counts, never conversions from ingredient quantities.
 * Same-UPC names must agree; differing or partially missing unit prices are omitted.
 */
export function mealPlanItems(draft: MealPlanDraft): ShoppingListItem[] {
  const aggregate = aggregateMealPlan(draft);

  if (!aggregate.ready) {
    throw new MealPlanValidationError("Review every current ingredient before preparing the list.");
  }

  const items = new Map<string, ShoppingListItem>();

  for (const ingredient of aggregate.ingredients) {
    if (ingredient.decision?.choice === "buy") {
      addPurchase(items, ingredient.decision);
    }
  }

  return [...items.values()];
}
