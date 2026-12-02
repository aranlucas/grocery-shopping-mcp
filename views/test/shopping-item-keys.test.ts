import { expect, it } from "vitest";
import { keyedShoppingItems } from "../app/shopping-item-keys.js";

it("keeps duplicate legacy lines distinct when unrelated items move", () => {
  const milk = { productName: "Milk", upc: "001", quantity: 1 };
  const bread = { productName: "Bread", quantity: 1 };
  const original = keyedShoppingItems([milk, bread, milk]);
  const reordered = keyedShoppingItems([bread, milk, milk]);

  expect(original[0].key).not.toBe(original[2].key);
  expect(reordered.map((row) => row.key)).toEqual([
    original[1].key,
    original[0].key,
    original[2].key,
  ]);
});
