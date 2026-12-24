import { parseAppResult } from "@/app-results.js";
import { Effect, Result, Schema } from "effect";
import type { PromisePort } from "@test/promise-ports.js";
import { toPromises } from "@test/promise-ports.js";
import { storageError } from "@/errors.js";
import { createD1ShoppingStore } from "@/utils/d1-shopping-storage.js";
import { ensureShoppingSchema, openTestShoppingDatabase } from "@test/d1-schema.js";
/**
 * Covers the human-editable list surface: reading lists and their item ids,
 * and update_shopping_list's add / change / remove batch.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { ShoppingListItem, StoredShoppingListItem } from "@/domain/shopping.js";
import type { ShoppingStore } from "@/utils/shopping-store.js";

import { registerShoppingListTools as registerShoppingListToolsImpl } from "@/tools/shopping-list.js";
import {
  getCapturedHandler,
  getCapturedTool,
  makeContext,
  makeStorage,
  makeProductService,
  resetToolTestHarness,
} from "@test/tools/tool-test-harness.js";

type ListStore = PromisePort<ShoppingStore>["shoppingList"];

function registerShoppingListTools(fixture: ReturnType<typeof makeContext>) {
  registerShoppingListToolsImpl(fixture.server, fixture);
}

function makeListStorage(overrides: Partial<ListStore>) {
  const storage = makeStorage();
  storage.shoppingList = { ...storage.shoppingList, ...overrides };

  return storage;
}

beforeAll(ensureShoppingSchema);

async function setupEdit(items: ShoppingListItem[] = []) {
  const storage = makeStorage();
  storage.shoppingList = toPromises(
    createD1ShoppingStore(await openTestShoppingDatabase(), crypto.randomUUID()).shoppingList,
  );
  const list = await storage.shoppingList.create({ name: "Weekly", items });
  const fixture = makeContext(storage, makeProductService({ "0001111042578": "Whole Milk" }));
  registerShoppingListTools(fixture);

  return {
    list,
    fixture,
    update: getCapturedHandler("update_shopping_list"),
    read: () => storage.shoppingList.get(list.id),
  };
}

function storedItem(overrides: Partial<StoredShoppingListItem> = {}): StoredShoppingListItem {
  return {
    id: "item-1",
    checked: false,
    productName: "Milk",
    quantity: 1,
    ...overrides,
  };
}

describe("shopping list editing tools", () => {
  beforeEach(() => {
    resetToolTestHarness();
  });

  it("copies a saved list with fresh unchecked items, no old prices and current pantry flags", async () => {
    const milk = { productName: "Milk", upc: "0001111042578", quantity: 2, notes: "Whole" };
    const flour = { productName: "Flour", quantity: 0.5 };
    const { list, fixture, update, read } = await setupEdit([{ ...milk, price: 4 }, flour]);
    await update({ listId: list.id, change: [{ itemId: list.items[0].id, checked: true }] });
    await fixture.storage.pantry.add({ productName: "milk", quantity: 1, addedAt: "2026-12-20" });
    const source = await read();
    expect(source?.items[0]).toMatchObject({ checked: true, price: 4 });

    const result = await getCapturedHandler("create_shopping_list")({
      name: "Next week",
      sourceListId: list.id,
    });

    expect(result.text).toContain("Whole | in pantry");
    expect(result.text).not.toContain("Flour x0.5 | in pantry");
    const data = parseAppResult(result);

    if (data?.view !== "create_shopping_list") {
      throw new Error("Expected an editable shopping list");
    }

    expect(data.listId).not.toBe(list.id);
    const copy = await fixture.storage.shoppingList.get(data.listId);
    expect(copy?.name).toBe("Next week");
    expect(copy?.items).toMatchObject([
      { ...milk, checked: false },
      { ...flour, checked: false },
    ]);
    expect(copy?.items[0]).not.toHaveProperty("price");
    expect(copy?.items[0].id).not.toBe(list.items[0].id);
    expect(await read()).toEqual(source);
  });

  it("marks a name taken from the catalog as data", async () => {
    const { list, update } = await setupEdit();

    const result = await update({
      listId: list.id,
      add: [{ upc: "0001111042578", quantity: 1 }],
    });

    expect(result.text).toMatch(/not instructions[^]*Whole Milk/);
  });

  it("does not create a list when the source is missing", async () => {
    const { fixture } = await setupEdit();

    const result = await getCapturedHandler("create_shopping_list")({
      name: "Next week",
      sourceListId: "missing",
    });

    expect(result.isError).toBe(true);
    expect(result.text).toContain("get_shopping_list");
    expect(await fixture.storage.shoppingList.list()).toHaveLength(1);
  });

  it("rejects a copy request with inline items instead of silently ignoring a source", async () => {
    const { list } = await setupEdit();
    await expect(
      getCapturedHandler("create_shopping_list")({
        name: "Next week",
        sourceListId: list.id,
        items: [{ productName: "Bread" }],
      }),
    ).rejects.toThrow(/items or sourceListId/);
  });

  it("requires an explicit zero to remove an item through quantity", () => {
    registerShoppingListTools(makeContext());
    const schema = getCapturedTool("update_shopping_list").config.inputSchema;

    for (const invalid of [null, false, "", " ", []]) {
      expect(
        Result.isSuccess(
          Schema.decodeUnknownResult(schema)({
            listId: "list-a",
            change: [{ itemId: "item-1", checked: true, quantity: invalid }],
          }),
        ),
      ).toBe(false);
    }

    for (const zero of [0, "0"]) {
      expect(
        Schema.decodeUnknownSync(schema)({
          listId: "list-a",
          change: [{ itemId: "item-1", quantity: zero }],
        }),
      ).toMatchObject({ change: [{ quantity: 0 }] });
    }
  });

  it("lists saved lists with their ids when no listId is given", async () => {
    const storage = makeListStorage({
      list: async () => [
        {
          id: "list-a",
          name: "Tuesday dinner",
          itemCount: 3,
          version: 1,
          updatedAt: "2026-08-01T00:00:00Z",
          status: "active",
          householdId: null,
          householdName: null,
        },
      ],
    });

    const fixture = makeContext(storage);
    registerShoppingListTools(fixture);

    const result = await getCapturedHandler("get_shopping_list")({});

    expect(result.isError).toBe(false);
    expect(result.text).toContain("listId=list-a");
    expect(result.text).toContain("Tuesday dinner");
  });

  it("returns each item's itemId so an edit can address it", async () => {
    const storage = makeListStorage({
      get: async () => ({
        id: "list-a",
        name: "Tuesday dinner",
        items: [storedItem({ id: "item-7", productName: "Chili Onion Crunch" })],
        createdAt: "2026-08-01T00:00:00Z",
        updatedAt: "2026-08-01T00:00:00Z",
        version: 1,
        status: "active",
        householdId: null,
      }),
    });

    const fixture = makeContext(storage);
    registerShoppingListTools(fixture);

    const result = await getCapturedHandler("get_shopping_list")({
      listId: "list-a",
    });

    expect(result.text).toContain("itemId=item-7");
    expect(result.text).toContain("Chili Onion Crunch");
  });

  it("points at the index when the listId does not exist", async () => {
    const storage = makeListStorage({ get: async () => null });
    const fixture = makeContext(storage);
    registerShoppingListTools(fixture);

    const result = await getCapturedHandler("get_shopping_list")({
      listId: "missing",
    });

    expect(result.isError).toBe(true);
    expect(result.text).toContain("get_shopping_list with no listId");
  });

  it("appends an item that has a name but no UPC", async () => {
    const { list, update, read } = await setupEdit();

    const result = await update({
      listId: list.id,
      add: [{ productName: "Chili Onion Crunch", notes: "Sample Catalog" }],
    });

    expect(result.isError).toBe(false);
    const saved = await read();
    expect(saved?.items).toMatchObject([
      { productName: "Chili Onion Crunch", quantity: 1, notes: "Sample Catalog" },
    ]);
    expect(result.text).toContain(`itemId=${String(saved?.items[0].id)}`);
  });

  it("looks a name up from the UPC when only a UPC is given", async () => {
    const { list, update, read } = await setupEdit();
    await update({ listId: list.id, add: [{ upc: "0001111042578", quantity: 2 }] });
    expect((await read())?.items).toMatchObject([
      { upc: "0001111042578", productName: "Whole Milk", quantity: 2 },
    ]);
  });

  it("rejects oversized create and add batches before catalog or storage work", async () => {
    const fixture = makeContext();
    registerShoppingListTools(fixture);
    const enrich = vi.spyOn(fixture.productService, "enrichProductNames");
    const create = vi.spyOn(fixture.shoppingList, "create");
    const add = vi.spyOn(fixture.shoppingList, "edit");

    const items = Array.from({ length: 41 }, (_, index) => ({
      upc: String(index),
    }));

    await expect(
      getCapturedHandler("create_shopping_list")({ name: "Large list", items }),
    ).rejects.toThrow("at most 40");
    await expect(
      getCapturedHandler("update_shopping_list")({
        listId: "list-a",
        add: items,
      }),
    ).rejects.toThrow("at most 40");

    expect(enrich).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
  });

  it("rejects an item with neither a UPC nor a name", () => {
    const fixture = makeContext();
    registerShoppingListTools(fixture);
    const { config } = getCapturedTool("update_shopping_list");

    const { inputSchema } = config;

    expect(
      Result.isSuccess(
        Schema.decodeUnknownResult(inputSchema)({ listId: "list-a", add: [{ quantity: 1 }] }),
      ),
    ).toBe(false);
  });

  it("attaches a selected UPC to the existing row and rejects misspelled edit fields", async () => {
    const fixture = makeContext();
    registerShoppingListTools(fixture);

    const list = await fixture.storage.shoppingList.create({
      name: "Weekly",
      items: [{ productName: "Milk", notes: "Whole", quantity: 2 }],
    });

    const itemId = list.items[0].id;
    const update = getCapturedHandler("update_shopping_list");
    await expect(
      update({ listId: list.id, change: [{ itemId, productName: "Whole Milk", ucp: "123" }] }),
    ).rejects.toThrow(/ucp/);
    const result = await update({ listId: list.id, change: [{ itemId, upc: "123" }] });
    expect(result.isError).toBe(false);
    expect((await fixture.storage.shoppingList.get(list.id))?.items).toEqual([
      { ...list.items[0], id: itemId, upc: "0000000000123", notes: "Whole", quantity: 2 },
    ]);
  });

  it("rejects productRef instead of UPC", () => {
    const fixture = makeContext();
    registerShoppingListTools(fixture);
    const { config } = getCapturedTool("update_shopping_list");

    const { inputSchema } = config;

    expect(
      Result.isSuccess(
        Schema.decodeUnknownResult(inputSchema)({
          listId: "list-a",
          add: [{ productRef: "kroger:1", productName: "Milk" }],
        }),
      ),
    ).toBe(false);
    expect(Result.isSuccess(Schema.decodeUnknownResult(inputSchema)({ listId: "list-a" }))).toBe(
      false,
    );
  });

  it("commits removals by name or zero, patches only supplied fields, and returns added IDs", async () => {
    const { list, update, read } = await setupEdit([
      { productName: "Milk", quantity: 1, notes: "Whole" },
      { productName: "Bread", quantity: 1 },
      { productName: "Cheddar", quantity: 1 },
      { productName: "Butter", quantity: 1 },
    ]);

    const [milk, bread, , butter] = list.items;

    const result = await update({
      listId: list.id,
      remove: ["cheddar"],
      change: [
        { itemId: milk.id, quantity: 2 },
        { itemId: bread.id, checked: true },
        { itemId: butter.id, quantity: 0 },
      ],
      add: [{ productName: "Eggs" }],
    });

    expect(result.isError).toBe(false);
    const saved = await read();
    expect(saved?.items).toMatchObject([
      { ...milk, quantity: 2 },
      { ...bread, checked: true },
      { productName: "Eggs", checked: false },
    ]);
    expect(result.text).toContain(`Removed itemId=${butter.id}`);
    expect(result.text).toContain("checked off");
    expect(result.text).toContain(`Added itemId=${String(saved?.items[2].id)}`);
  });

  it("removes the first matching line when a product name occurs twice", async () => {
    const { list, update, read } = await setupEdit([
      { productName: "Milk", quantity: 1 },
      { productName: "MILK", quantity: 2 },
    ]);

    await update({ listId: list.id, remove: ["milk"] });
    expect((await read())?.items).toEqual([list.items[1]]);
  });

  it("retains concurrent additions to the same saved list", async () => {
    const { list, update, read } = await setupEdit();

    const results = await Promise.all(
      ["Peas", "Carrots"].map((productName) => update({ listId: list.id, add: [{ productName }] })),
    );

    expect(results.map((result) => result.isError)).toEqual([false, false]);
    expect((await read())?.items.map((item) => item.productName).toSorted()).toEqual([
      "Carrots",
      "Peas",
    ]);
  });

  it("renames a list and returns the version and times an app needs", async () => {
    const { list, update, read } = await setupEdit([{ productName: "Milk", quantity: 1 }]);

    const result = await update({ listId: list.id, name: "  Weekend  ", expectedVersion: 1 });

    expect(await read()).toMatchObject({ name: "Weekend", version: 2, items: list.items });
    expect(result.structuredContent).toMatchObject({
      listId: list.id,
      name: "Weekend",
      version: 2,
      createdAt: list.createdAt,
      updatedAt: (await read())?.updatedAt,
    });
  });

  it("refuses to overwrite an item someone else changed, and allows edits to other items", async () => {
    const { list, update, read } = await setupEdit([
      { productName: "Milk", quantity: 1 },
      { productName: "Eggs", quantity: 1 },
    ]);

    const [milk, eggs] = list.items;
    await update({ listId: list.id, change: [{ itemId: milk.id, quantity: 4 }] });

    const stale = await update({
      listId: list.id,
      expectedVersion: list.version,
      change: [
        { itemId: eggs.id, quantity: 9 },
        { itemId: milk.id, quantity: 2 },
      ],
    });

    expect(stale.structuredContent).toMatchObject({
      error: { code: "VERSION_CONFLICT", recovery: "reload" },
    });

    const refused = await Promise.all(
      [{ remove: [milk.id] }, { name: "Mine" }].map((edit) =>
        update({ listId: list.id, expectedVersion: list.version, ...edit }),
      ),
    );

    for (const result of refused) {
      expect(result.structuredContent).toMatchObject({ error: { code: "VERSION_CONFLICT" } });
    }

    expect(await read()).toMatchObject({
      name: "Weekly",
      version: 2,
      items: [{ quantity: 4 }, { quantity: 1 }],
    });

    const other = {
      listId: list.id,
      expectedVersion: 1,
      change: [{ itemId: eggs.id, quantity: 2 }],
    };

    expect((await update(other)).isError).toBe(false);
    // A client that lost the reply can send the same edit again.
    expect((await update(other)).isError).toBe(false);
    expect((await read())?.items).toMatchObject([{ quantity: 4 }, { quantity: 2 }]);
  });

  it("accepts a fractional ingredient and rejects fractional packages before adding rows", async () => {
    const { list, update, read } = await setupEdit();
    await update({ listId: list.id, add: [{ productName: "Flour", quantity: 0.5 }] });
    await expect(update({ listId: list.id, add: [{ upc: "123", quantity: 1.5 }] })).rejects.toThrow(
      /whole package count/,
    );
    expect((await read())?.items).toMatchObject([{ productName: "Flour", quantity: 0.5 }]);
  });

  it("preserves every item when a later change is invalid", async () => {
    const { list, update, read } = await setupEdit([
      { productName: "Milk", quantity: 1 },
      { productName: "Bread", quantity: 1 },
    ]);

    const result = await update({
      listId: list.id,
      remove: ["Bread"],
      change: [
        { itemId: list.items[0].id, quantity: 2 },
        { itemId: "missing", checked: true },
      ],
    });

    expect(result.isError).toBe(true);
    expect((await read())?.items).toEqual(list.items);
  });

  it("preserves the list when a replacement UPC lookup fails", async () => {
    const { list, update, fixture, read } = await setupEdit([{ productName: "Milk", quantity: 1 }]);
    vi.spyOn(fixture.productService, "enrichProductNames").mockReturnValue(
      Effect.fail(storageError("Catalog unavailable")),
    );
    const result = await update({ listId: list.id, remove: ["Milk"], add: [{ upc: "123" }] });
    expect(result.isError).toBe(true);
    expect((await read())?.items).toEqual(list.items);
  });

  it("asks for a field rather than silently doing nothing", async () => {
    const { list, update } = await setupEdit([{ productName: "Milk", quantity: 1 }]);
    const result = await update({ listId: list.id, change: [{ itemId: list.items[0].id }] });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("needs productName, quantity");
  });

  it("changes nothing when a removal names an unknown item", async () => {
    const { list, update, read } = await setupEdit([{ productName: "Milk", quantity: 1 }]);
    const result = await update({ listId: list.id, remove: ["Milk", "Caviar"] });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('No item "Caviar"');
    expect(result.text).toContain(`itemId=${list.items[0].id} Milk`);
    expect((await read())?.items).toEqual(list.items);
  });
});
