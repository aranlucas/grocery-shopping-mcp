import { validationError, notFoundError } from "../errors.js";
import { MAX_LIST_ITEMS } from "./shopping-schemas.js";
import {
  hasValidPackageCount,
  PACKAGE_COUNT_MESSAGE,
  type ShoppingList,
  type ShoppingListItem,
  type ShoppingListItemPatch,
  type StoredShoppingListItem,
} from "./shopping.js";

export interface ListEdit {
  add?: ShoppingListItem[];
  /** `replacesUpc` applies the change only while the item still holds that product. */
  change?: Array<ShoppingListItemPatch & { itemId: string; replacesUpc?: string }>;
  remove?: string[];
}

export function newListItems(items: ShoppingListItem[]): StoredShoppingListItem[] {
  return items.map((item) => ({
    ...item,
    id: `item_${crypto.randomUUID().replaceAll("-", "")}`,
    checked: false,
  }));
}

/** Validate and apply the whole edit to one version of the list. */
export function applyListEdit(list: ShoppingList, edit: ListEdit) {
  const removed = new Set<string>();

  const ids = new Set(list.items.map((item) => item.id));
  const firstIdByName = new Map<string, string>();

  for (const item of list.items) {
    const name = item.productName.toLowerCase();

    if (!firstIdByName.has(name)) {
      firstIdByName.set(name, item.id);
    }
  }

  for (const ref of edit.remove ?? []) {
    const key = ref.trim().toLowerCase();

    const id = ids.has(ref) ? ref : firstIdByName.get(key);

    if (id === undefined) {
      throw notFoundError(
        `No item "${ref}" on listId=${list.id}. Nothing was changed. Items: ${list.items.map((row) => `itemId=${row.id} ${row.productName}`).join("; ")}`,
      );
    }

    removed.add(id);
  }

  const items = list.items.filter((item) => !removed.has(item.id));
  const indexById = new Map(items.map((item, index) => [item.id, index]));
  const changed: StoredShoppingListItem[] = [];

  for (const { itemId, replacesUpc, ...patch } of edit.change ?? []) {
    if (!Object.keys(patch).length) {
      throw validationError(
        `Change for itemId=${itemId} needs productName, quantity, upc, price, notes, or checked.`,
      );
    }

    const index = indexById.get(itemId);

    if (index === undefined) {
      throw notFoundError(`No list item ${itemId}. Read get_shopping_list for current item IDs.`);
    }

    const current = items[index];
    const changesProduct = patch.upc !== undefined && patch.upc !== current.upc;

    // Repeating a swap that was already saved is safe, so only another product is refused.
    if (replacesUpc !== undefined && replacesUpc !== current.upc && changesProduct) {
      throw validationError(
        `itemId=${itemId} no longer has upc=${replacesUpc}; nothing was changed. Read get_shopping_list, then check the list again.`,
      );
    }

    const updated = { ...current, ...patch };

    // The saved price belongs to the product it was saved with.
    if (changesProduct && patch.price === undefined) {
      delete updated.price;
    }

    if (
      (patch.upc !== undefined || patch.quantity !== undefined) &&
      !hasValidPackageCount(updated)
    ) {
      throw validationError(PACKAGE_COUNT_MESSAGE);
    }

    items[index] = updated;
    changed.push(updated);
  }

  const added = newListItems(edit.add ?? []);

  if (items.length + added.length > MAX_LIST_ITEMS) {
    throw validationError(
      `A list holds at most ${MAX_LIST_ITEMS} items. Remove items or create a new list.`,
    );
  }

  return {
    // Storage writes this edit as the next version.
    list: { ...list, items: [...items, ...added], version: list.version + 1 },
    added,
    changed,
    removed: [...removed],
  };
}
