import type { ShoppingListItemData } from "../shared/types.js";

/** Older lists and recorded orders can contain multiple lines without item IDs. */
export function keyedShoppingItems(items: readonly ShoppingListItemData[]) {
  const occurrences = new Map<string, number>();

  return items.map((item) => {
    if (item.id !== undefined) {
      return { item, key: `id:${item.id}` };
    }

    const identity = JSON.stringify([
      item.upc,
      item.productName,
      item.notes,
      item.price,
      item.quantity,
    ]);

    const occurrence = occurrences.get(identity) ?? 0;
    occurrences.set(identity, occurrence + 1);

    return { item, key: `line:${identity}:${occurrence}` };
  });
}
