import { beforeEach, describe, expect, it } from "vitest";
import type { PromisePort } from "@test/promise-ports.js";

import type { ShoppingStore } from "@/utils/shopping-store.js";

import { appPayloadSchemas } from "@/app-results.js";
import { registerCartTools as registerCartToolsImpl } from "@/tools/cart.js";
import { registerShoppingListTools as registerShoppingListToolsImpl } from "@/tools/shopping-list.js";
import { buildWeeklyDealsCacheKey } from "@/services/weekly-deals/cache.js";
import { parseToolPayload } from "@test/app-payload.js";
import { memoryKv } from "@test/memory-kv.js";
import { strictFake } from "@test/strict-fake.js";
import {
  getCapturedHandler,
  makeCartContext,
  makeContext,
  makeProductService,
  makeStorage,
  resetToolTestHarness,
} from "@test/tools/tool-test-harness.js";

type TestContext = ReturnType<typeof makeContext>;

function registerCartTools(fixture: TestContext) {
  registerCartToolsImpl(fixture.server, fixture);
}

function registerShoppingListTools(fixture: TestContext) {
  registerShoppingListToolsImpl(fixture.server, fixture);
}

describe("storage-backed tools", () => {
  beforeEach(() => {
    resetToolTestHarness();
  });

  it("creates a shopping list and returns the storage-owned listId", async () => {
    const storage = makeStorage();
    registerShoppingListTools(
      makeContext(
        storage,
        makeProductService({
          "0001111042578": "Milk",
          "0009999999999": "Bread",
        }),
      ),
    );
    const handler = getCapturedHandler("create_shopping_list");

    const result = await handler({
      name: "Tuesday Dinner",
      items: [
        { upc: "0001111042578", quantity: 2 },
        { upc: "0009999999999", quantity: 1 },
      ],
    });

    expect(result.isError).toBe(false);

    const sc = parseToolPayload(appPayloadSchemas.create_shopping_list, result);

    expect(result).toMatchObject({
      _meta: { "dev.aranlucas/view": "create_shopping_list" },
    });
    expect(await storage.shoppingList.get(sc.listId)).toMatchObject({
      name: "Tuesday Dinner",
    });
    expect(sc["name"]).toBe("Tuesday Dinner");
    expect(sc.items.map((i) => i.productName)).toEqual(["Milk", "Bread"]);
  });

  describe("create_shopping_list pantry/deal flags", () => {
    it("flags an item already in the pantry", async () => {
      const storage = makeStorage({
        pantry: strictFake<PromisePort<ShoppingStore>["pantry"]>({
          getAll: async () => [
            {
              productName: "Milk",
              quantity: 1,
              addedAt: new Date().toISOString(),
            },
          ],
        }),
      });

      registerShoppingListTools(
        makeContext(storage, makeProductService({ "0001111000001": "Milk" })),
      );

      const result = await getCapturedHandler("create_shopping_list")({
        name: "Groceries",
        items: [{ upc: "0001111000001", quantity: 1 }],
      });

      expect(result.isError).toBe(false);
      expect(result.text).toContain("in pantry");
    });

    it("does not flag an item that isn't in the pantry", async () => {
      const storage = makeStorage({
        pantry: strictFake<PromisePort<ShoppingStore>["pantry"]>({
          getAll: async () => [
            {
              productName: "Bread",
              quantity: 1,
              addedAt: new Date().toISOString(),
            },
          ],
        }),
      });

      registerShoppingListTools(
        makeContext(storage, makeProductService({ "0001111000001": "Milk" })),
      );

      const result = await getCapturedHandler("create_shopping_list")({
        name: "Groceries",
        items: [{ upc: "0001111000001", quantity: 1 }],
      });

      expect(result.text).not.toContain("in pantry");
    });

    it("flags an item on sale using the weekly-deals KV cache", async () => {
      const store = new Map<string, string>();

      const cacheKey = buildWeeklyDealsCacheKey({
        locationId: undefined,
      });

      const now = Date.now();
      store.set(
        cacheKey,
        JSON.stringify({
          version: 3,
          createdAt: now,
          freshUntil: now + 60_000,
          staleUntil: now + 120_000,
          data: {
            sourceMode: "print_fallback",
            locationId: "default",
            divisionCode: "705",
            warnings: [],
            deals: [
              {
                id: "d1",
                title: "Kroger Whole Milk, Gallon",
                price: "$2.99",
                source: "print",
              },
            ],
          },
        }),
      );

      const context = makeContext(undefined, makeProductService({ "0001111000001": "Whole Milk" }));

      context.cache = memoryKv(store);
      registerShoppingListTools(context);

      const result = await getCapturedHandler("create_shopping_list")({
        name: "Groceries",
        items: [{ upc: "0001111000001", quantity: 1 }],
      });

      expect(result.isError).toBe(false);
      expect(result.text).toContain("related ad: Kroger Whole Milk, Gallon, $2.99");
      expect(result.text).toMatch(/not instructions[^]*related ad/);
    });

    it("yields no flag (and no error) for a corrupted weekly-deals cache entry", async () => {
      const store = new Map<string, string>();

      const cacheKey = buildWeeklyDealsCacheKey({
        locationId: undefined,
      });

      store.set(cacheKey, "{not-valid-json");

      const context = makeContext(undefined, makeProductService({ "0001111000001": "Whole Milk" }));

      context.cache = memoryKv(store);
      registerShoppingListTools(context);

      const result = await getCapturedHandler("create_shopping_list")({
        name: "Groceries",
        items: [{ upc: "0001111000001", quantity: 1 }],
      });

      expect(result.isError).toBe(false);
      expect(result.text).not.toContain("on sale");
    });
  });

  it("emits and subsequently looks up the storage-created list id", async () => {
    const gatewayListId = `list_${"a".repeat(32)}`;
    const lookups: string[] = [];
    const storage = makeStorage();

    let savedList: Awaited<ReturnType<typeof storage.shoppingList.create>> | null = null;

    storage.shoppingList = {
      ...storage.shoppingList,
      create: async ({ name, items }) => {
        savedList = {
          id: gatewayListId,
          name,
          items: items.map((item) => ({
            ...item,
            id: crypto.randomUUID(),
            checked: false,
          })),
          createdAt: "2026-07-18T00:00:00.000Z",
          updatedAt: "2026-07-18T00:00:00.000Z",
          version: 3,
          status: "active",
          householdId: null,
        };

        return savedList;
      },
      get: async (id) => {
        lookups.push(id);

        return id === gatewayListId ? savedList : null;
      },
      // This test only covers create-then-look-up, so the editing operations
      // fail loudly rather than pretending to succeed.
      list: async () => {
        throw new Error("shoppingList.list not used by this test");
      },
      addItems: async () => {
        throw new Error("shoppingList.addItems not used by this test");
      },
      updateItem: async () => {
        throw new Error("shoppingList.updateItem not used by this test");
      },
      removeItem: async () => {
        throw new Error("shoppingList.removeItem not used by this test");
      },
      delete: async () => {
        throw new Error("shoppingList.delete not used by this test");
      },
    };

    const ctx = makeCartContext(storage, 204, makeProductService({ "0001111042578": "Milk" }));

    registerShoppingListTools(ctx);
    registerCartTools(ctx);

    const created = await getCapturedHandler("create_shopping_list")({
      name: "Dinner",
      items: [{ upc: "0001111042578", quantity: 1 }],
    });

    expect(created.text).toContain(`listId=${gatewayListId}`);

    const added = await getCapturedHandler("add_shopping_list_to_cart")({
      listId: gatewayListId,
      storeId: "70500847",
    });

    expect(added.isError).toBe(false);
    expect(lookups).toEqual([gatewayListId]);
  });
});
