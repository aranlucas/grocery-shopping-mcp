import type { addShoppingListToCartInputSchema } from "./cart.js";
import type { checkShoppingListInputSchema } from "./list-check.js";
import type { updateInventoryInputSchema } from "./inventory.js";
import type { recordOrderInputSchema } from "./orders.js";
import type {
  createShoppingListInputSchema,
  deleteShoppingListInputSchema,
  getShoppingListInputSchema,
  updateShoppingListInputSchema,
} from "./shopping-list.js";

export type AddShoppingListToCartArgs = (typeof addShoppingListToCartInputSchema)["Type"];

export type CreateShoppingListArgs = (typeof createShoppingListInputSchema)["Encoded"];

export type UpdateInventoryArgs = (typeof updateInventoryInputSchema)["Encoded"];

export type UpdateShoppingListArgs = (typeof updateShoppingListInputSchema)["Encoded"];

export type DeleteShoppingListArgs = (typeof deleteShoppingListInputSchema)["Encoded"];

export type CheckShoppingListArgs = (typeof checkShoppingListInputSchema)["Encoded"];

export type GetShoppingListArgs = (typeof getShoppingListInputSchema)["Encoded"];

export type RecordOrderArgs = (typeof recordOrderInputSchema)["Encoded"];
