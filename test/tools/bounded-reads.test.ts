/** Saved lists, pantry and equipment have no size limit, so reads return a page and say what is left. */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { parseAppResult } from "@/app-results.js";
import { registerInventoryTools } from "@/tools/inventory.js";
import { registerShoppingListTools } from "@/tools/shopping-list.js";
import { createD1ShoppingStore } from "@/utils/d1-shopping-storage.js";
import { ensureShoppingSchema, openTestShoppingDatabase } from "@test/d1-schema.js";
import { toPromises } from "@test/promise-ports.js";
import {
  getCapturedHandler,
  makeContext,
  makeStorage,
  resetToolTestHarness,
} from "@test/tools/tool-test-harness.js";
import type { TestToolResult } from "@test/v2-tool-handler.js";
import { z } from "zod";

beforeAll(ensureShoppingSchema);

beforeEach(resetToolTestHarness);

async function setup() {
  const store = toPromises(
    createD1ShoppingStore(await openTestShoppingDatabase(), crypto.randomUUID()),
  );

  const storage = {
    ...makeStorage(),
    shoppingList: store.shoppingList,
    pantry: store.pantry,
    equipment: store.equipment,
    updateInventory: store.updateInventory,
  };

  const fixture = makeContext(storage);
  registerShoppingListTools(fixture.server, fixture);
  registerInventoryTools(fixture.server, fixture);

  return store;
}

const numbered = (count: number, prefix: string) =>
  Array.from({ length: count }, (_, index) => `${prefix} ${String(index).padStart(3, "0")}`);

type ListsQuery = { name?: string };

type ProfileOffsets = { pantryOffset?: number; equipmentOffset?: number };

function listsPage(result: TestToolResult) {
  const data = parseAppResult(result);

  if (data?.view !== "shopping_lists") {
    throw new Error("Expected the lists view");
  }

  return data;
}

async function saveLists(names: string[]) {
  const store = await setup();

  await Promise.all(names.map((name) => store.shoppingList.create({ name, items: [] })));

  return store;
}

/** Follows nextOffset the way a caller would. */
async function readAll(query: ListsQuery, offset = 0): Promise<string[]> {
  const result = await getCapturedHandler("get_shopping_list")({ ...query, offset });
  const { lists, nextOffset } = listsPage(result);
  const rest = nextOffset === undefined ? [] : await readAll(query, nextOffset);

  return [...lists.map((list) => list.name), ...rest].toSorted();
}

describe("saved lists", () => {
  it("returns one page and says how to read the rest", async () => {
    const names = numbered(120, "List");
    await saveLists(names);

    const result = await getCapturedHandler("get_shopping_list")({});

    expect(listsPage(result)).toMatchObject({ total: 120, nextOffset: 50 });
    expect(listsPage(result).lists).toHaveLength(50);
    expect(result.text).toContain("120 shopping list(s)");
    expect(result.text).toContain("nextOffset=50");
    expect(await readAll({})).toEqual(names);
  });

  it("offers no further page when every list fits", async () => {
    await saveLists(numbered(50, "List"));

    const result = await getCapturedHandler("get_shopping_list")({});

    expect(listsPage(result).lists).toHaveLength(50);
    expect(listsPage(result).nextOffset).toBeUndefined();
    expect(result.text).not.toContain("nextOffset");
  });

  it("finds a list by name when it is not on the first page", async () => {
    const store = await saveLists(["Birthday party"]);

    const [oldest] = await store.shoppingList.list();

    // Lists come newest first, so the clock must move on for this one to be last.
    await vi.waitUntil(() => Date.now() > Date.parse(oldest.updatedAt));
    await Promise.all(
      numbered(60, "List").map((name) => store.shoppingList.create({ name, items: [] })),
    );
    expect((await store.shoppingList.list()).at(-1)?.id).toBe(oldest.id);

    const result = await getCapturedHandler("get_shopping_list")({ name: "birthday" });

    expect(parseAppResult(result)).toMatchObject({
      view: "create_shopping_list",
      name: "Birthday party",
    });
  });

  it("pages the lists that match a name", async () => {
    const names = numbered(60, "Dinner");
    await saveLists([...names, "Lunch"]);

    const result = await getCapturedHandler("get_shopping_list")({ name: "dinner" });

    expect(listsPage(result)).toMatchObject({ total: 60, nextOffset: 50, name: "dinner" });
    expect(result.text).toContain('60 lists match "dinner"');
    expect(await readAll({ name: "dinner" })).toEqual(names);
  });

  it("counts every remaining list after a delete, not only those shown", async () => {
    const store = await saveLists(numbered(61, "List"));
    const [doomed] = await store.shoppingList.list();

    const result = await getCapturedHandler("delete_shopping_list")({ listId: doomed.id });

    expect(listsPage(result)).toMatchObject({ total: 60, nextOffset: 50 });
    expect(listsPage(result).lists).toHaveLength(50);
    expect(result.text).toContain("60 list(s) remain");
  });
});

describe("pantry and equipment", () => {
  const profileSchema = z.object({
    pantry: z.array(z.object({ name: z.string() })),
    pantryTotal: z.number(),
    pantryNextOffset: z.number().optional(),
    equipment: z.array(z.object({ name: z.string() })),
    equipmentTotal: z.number(),
    equipmentNextOffset: z.number().optional(),
  });

  const addedAt = "2026-12-01T00:00:00.000Z";
  const foods = numbered(230, "Food");
  const tools = numbered(130, "Tool");

  async function readProfile(args: ProfileOffsets) {
    const result = await getCapturedHandler("get_shopping_profile")(args);

    return { text: result.text, ...profileSchema.parse(result.structuredContent) };
  }

  async function saveInventory() {
    const store = await setup();
    await store.pantry.add(foods.map((productName) => ({ productName, quantity: 1, addedAt })));
    await store.equipment.add(tools.map((equipmentName) => ({ equipmentName, addedAt })));

    return store;
  }

  it("returns one page of each and pages them separately", async () => {
    await saveInventory();

    const first = await readProfile({});

    expect(first).toMatchObject({
      pantryTotal: 230,
      pantryNextOffset: 100,
      equipmentTotal: 130,
      equipmentNextOffset: 100,
    });
    expect(first.text).toContain("pantryOffset=100");
    expect(first.text).toContain("equipmentOffset=100");

    const second = await readProfile({ pantryOffset: 100, equipmentOffset: 100 });
    const third = await readProfile({ pantryOffset: 200 });

    expect(second.equipmentNextOffset).toBeUndefined();
    expect(third.pantryNextOffset).toBeUndefined();
    expect(third.text).not.toContain("pantryOffset=");
    expect(
      [first, second, third].flatMap(({ pantry }) => pantry.map(({ name }) => name)).toSorted(),
    ).toEqual(foods);
    expect(
      [first, second].flatMap(({ equipment }) => equipment.map(({ name }) => name)).toSorted(),
    ).toEqual(tools);
  });

  it("shows food that expires first, wherever it is saved", async () => {
    const store = await saveInventory();
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString();
    await store.pantry.add({ productName: "Zucchini", quantity: 1, addedAt, expiresAt: tomorrow });

    expect((await readProfile({})).pantry[0].name).toBe("Zucchini");
  });

  it("limits the inventory an update returns", async () => {
    await saveInventory();

    const result = await getCapturedHandler("update_inventory")({
      pantry: { add: [{ name: "Milk" }] },
      equipment: { add: [{ name: "Wok" }] },
    });

    const data = parseAppResult(result);

    expect(data).toMatchObject({ view: "pantry", total: 231 });
    expect(data?.view === "pantry" && data.items).toHaveLength(100);
    expect(result.text).toContain("100 of 231");
    expect(result.text).toContain("100 of 131");
    expect(result.text).toContain("get_shopping_profile");
    expect(result.text.split("\n").length).toBeLessThan(220);
  });
});
