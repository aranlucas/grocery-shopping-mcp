/// <reference types="vite/client" />
import type { ShoppingAppClient, ToolCall } from "./shared/types.js";
/** Local fixture preview. Excluded from the production HTML entry in vite.config.ts. */

import { type ChangeEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type AppData,
  appResult,
  type ListCheckContent,
  type ProductSearchResultsContent,
  type ShoppingListContent,
  type ShoppingListsContent,
  type WeeklyDealsContent,
} from "../src/app-results.js";
import { checkTotals } from "../src/domain/list-check.js";
import { ListCheckView } from "./app/views/list-check.js";
import { ProductSearchView } from "./app/views/product-search.js";
import { ShoppingListView } from "./app/views/shopping-list.js";
import { ShoppingListsView } from "./app/views/shopping-lists.js";
import { WeeklyDealsView } from "./app/views/weekly-deals.js";
import { ErrorDisplay, ProductSearchSkeleton } from "./shared/status.js";

type UpdateShoppingListTool = { name: "update_shopping_list" };

const PRODUCTS: ProductSearchResultsContent = {
  view: "search_products",
  totalProducts: 4,
  results: [
    {
      term: "Strawberries",
      failed: false,
      products: [
        {
          upc: "0001111000001",
          name: "Fresh Organic Strawberries",
          brand: "Simple Truth Organic",
          size: "1 lb",
          price: 3.99,
          regularPrice: 5.49,
          available: true,
          pickup: true,
          aisle: { description: "Produce" },
        },
        {
          upc: "0001111000002",
          name: "Fresh Strawberries, Family Size",
          size: "2 lb",
          price: 6.99,
          available: true,
          pickup: true,
        },
        {
          upc: "0001111000003",
          name: "Frozen Unsweetened Whole Strawberries",
          size: "16 oz",
          available: true,
          imageUrl: "data:image/png;base64,broken",
        },
        {
          upc: "0001111000004",
          name: "Chocolate Dipped Strawberries",
          size: "6 ct",
          price: 8.99,
          available: false,
        },
      ],
    },
  ],
};

const DEALS: WeeklyDealsContent = {
  view: "get_weekly_deals",
  validFrom: "Sep 9",
  validTill: "Sep 15",
  cache: { state: "fresh" },
  total: 7,
  nextOffset: 6,
  deals: [
    {
      title: "Fresh Strawberries",
      category: "Produce",
      price: "$2.99",
      savings: "Save $2",
      details: "1 lb package. With card. Limit 4 at this price.",
    },
    {
      title: "Hass Avocados",
      category: "Produce",
      price: "3 for $5",
      details: "Medium size. Sold individually.",
    },
    {
      title: "Organic Baby Spinach",
      category: "Produce",
      price: "$3.49",
      savings: "Save $1",
      details: "5 oz package. Simple Truth Organic.",
    },
    {
      title: "Boneless Skinless Chicken Breasts",
      category: "Meat & Seafood",
      price: "$2.49/lb",
      details: "Family pack. With card. Price varies by package weight.",
    },
    {
      title: "Atlantic Salmon Fillets",
      category: "Meat & Seafood",
      price: "$8.99/lb",
      savings: "Save $3/lb",
      details: "Farm raised. Fresh from the seafood counter.",
    },
    {
      title: "Greek Yogurt",
      category: "Dairy & Eggs",
      price: "10 for $10",
      details: "5.3 oz. Select varieties. Must buy 10 to receive this price.",
    },
  ],
};

/** The page "Show more deals" loads. */
const MORE_DEALS: WeeklyDealsContent = {
  view: "get_weekly_deals",
  validTill: DEALS.validTill,
  total: DEALS.total,
  deals: [
    {
      title: "Paper Towels",
      category: "Household & Personal Care",
      price: "$9.99",
      details: "6 double rolls. With card.",
    },
  ],
};

const LIST: ShoppingListContent = {
  view: "create_shopping_list",
  listId: "preview-list",
  name: "Dinner for the week",
  items: [
    {
      id: "item-1",
      checked: false,
      productName: "Fresh organic strawberries",
      upc: "0001111000001",
      price: 3.99,
      quantity: 2,
      notes: "Choose ripe berries for breakfast and the spinach salad.",
    },
    {
      id: "item-2",
      checked: false,
      productName: "Boneless skinless chicken breasts, family pack",
      upc: "0001111000005",
      price: 11.49,
      quantity: 1,
      notes: "Enough for two dinners. Freeze half after shopping.",
    },
    {
      id: "item-3",
      checked: true,
      productName: "Greek yogurt, plain and unsweetened",
      upc: "0001111000006",
      quantity: 3,
    },
    {
      id: "item-4",
      checked: false,
      productName: "Brown jasmine rice",
      quantity: 1,
      notes: "Keep this item on the list until a product is selected.",
    },
    {
      id: "item-5",
      checked: false,
      productName: "A large bunch of fresh herbs for the weekend meal",
      quantity: 1,
      notes: "Parsley or cilantro. Avoid the small plastic packets if a fresh bunch is available.",
    },
  ],
};

const CHECK_ITEMS: ListCheckContent["items"] = [
  {
    id: "item-1",
    productName: "Fresh organic strawberries",
    upc: "0001111000001",
    quantity: 2,
    notes: "Choose ripe berries for breakfast and the spinach salad.",
    status: "price_up",
    stock: "high",
    savedPrice: 3.99,
    currentPrice: 5.49,
    size: "1 lb",
    unitPrice: "$0.343/oz",
    swaps: [
      {
        upc: "0001111000011",
        name: "Driscoll's Organic Strawberries",
        size: "16 oz",
        price: 4.49,
        unitPrice: "$0.281/oz",
        stock: "high",
        saving: 2,
      },
    ],
  },
  {
    id: "item-2",
    productName: "Boneless skinless chicken breasts, family pack",
    upc: "0001111000005",
    quantity: 1,
    notes: "Enough for two dinners. Freeze half after shopping.",
    status: "out_of_stock",
    savedPrice: 11.49,
    currentPrice: 11.49,
    size: "1 each",
    swaps: [],
    swapNote: "size_unknown",
  },
  {
    id: "item-3",
    productName: "Greek yogurt, plain and unsweetened",
    upc: "0001111000006",
    quantity: 3,
    status: "available",
    stock: "high",
    currentPrice: 1.25,
    size: "5.3 oz",
    unitPrice: "$0.236/oz",
    swaps: [],
  },
  {
    id: "item-4",
    productName: "Brown jasmine rice",
    upc: "0001111000007",
    quantity: 1,
    status: "unknown",
    savedPrice: 3.29,
    swaps: [],
  },
];

/** The first check flags items; "all clear" shows a list with nothing to review. */
function previewCheck(items: ListCheckContent["items"]): ListCheckContent {
  return {
    view: "check_shopping_list",
    listId: "preview-list",
    name: "Dinner for the week",
    storeId: "70500847",
    storeName: "QFC University Village",
    modality: "PICKUP",
    items,
    totals: checkTotals(items),
  };
}

const CHECK = previewCheck(CHECK_ITEMS);

const CLEAR_CHECK = previewCheck(CHECK_ITEMS.filter((item) => item.status === "available"));

const LISTS: ShoppingListsContent = {
  view: "shopping_lists",
  total: 3,
  nextOffset: 2,
  lists: [
    {
      id: "preview-list",
      name: "Dinner for the week",
      itemCount: 5,
      updatedAt: "2026-09-20T18:00:00.000Z",
    },
    {
      id: "preview-list-2",
      name: "Saturday brunch",
      itemCount: 3,
      updatedAt: "2026-09-18T09:00:00.000Z",
      householdId: "preview-household",
      householdName: "Maple Street",
    },
  ],
};

/** The page "Show more lists" loads. */
const MORE_LISTS: ShoppingListsContent = {
  view: "shopping_lists",
  total: 3,
  lists: [
    {
      id: "preview-list-3",
      name: "Camping trip",
      itemCount: 12,
      updatedAt: "2026-09-01T09:00:00.000Z",
    },
  ],
};

function updatePreviewList(
  list: ShoppingListContent,
  args: Extract<ToolCall, UpdateShoppingListTool>["arguments"],
): ShoppingListContent {
  const removed = new Set(args.remove ?? []);

  const changes = new Map((args.change ?? []).map((change) => [change.itemId, change]));

  return {
    ...list,
    items: list.items
      .filter((item) => !item.id || !removed.has(item.id))
      .map((item) => {
        const change = item.id ? changes.get(item.id) : undefined;

        if (!change) {
          return item;
        }

        const { checked, quantity, upc, price, productName } = change;

        return {
          ...item,
          checked: checked ?? item.checked,
          quantity: quantity === undefined ? item.quantity : Number(quantity),
          productName: productName ?? item.productName,
          upc: upc ?? item.upc,
          price: price === undefined ? item.price : Number(price),
        };
      }),
  };
}

/** Views that open one another, as they do in a host. */
const LIST_VIEWS = new Set(["list", "lists", "check", "clear"]);

export function Preview() {
  const [view, setView] = useState("deals");
  const [theme, setTheme] = useState("light");
  const [fail, setFail] = useState(false);
  const [unknownCart, setUnknownCart] = useState(false);

  const handleUnknownCart = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => setUnknownCart(event.target.checked),
    [],
  );

  const [lastAction, setLastAction] = useState("No actions yet.");
  const [listData, setListData] = useState<AppData | null>(LIST);
  const listRef = useRef<ShoppingListContent>(LIST);
  const listsRef = useRef<ShoppingListsContent>(LISTS);

  const handleView = useCallback((event: ChangeEvent<HTMLSelectElement>) => {
    const next = event.target.value;
    setView(next);
    listRef.current = LIST;
    listsRef.current = LISTS;
    setListData({ lists: LISTS, check: CHECK, clear: CLEAR_CHECK }[next] ?? LIST);
  }, []);

  const handleTheme = useCallback(
    (event: ChangeEvent<HTMLSelectElement>) => setTheme(event.target.value),
    [],
  );

  const handleFail = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => setFail(event.target.checked),
    [],
  );

  useEffect(() => {
    document.documentElement.style.colorScheme = theme;
    document.documentElement.dataset.theme = theme;
    document.documentElement.classList.toggle("dark", theme === "dark");
  }, [theme]);

  const app = useMemo<ShoppingAppClient>(
    () => ({
      callServerTool: async (call: ToolCall) => {
        setLastAction(`Calling ${call.name}…`);
        await new Promise((resolve) => {
          setTimeout(resolve, 600);
        });

        if (unknownCart && call.name === "add_shopping_list_to_cart") {
          return {
            content: [
              {
                type: "text",
                text: "Preview: cart confirmation was lost. Check your Kroger cart before adding again.",
              },
            ],
            isError: true,
            structuredContent: {
              error: {
                code: "MUTATION_OUTCOME_UNKNOWN",
                recovery: "check_cart",
              },
            },
          };
        }

        if (fail) {
          return {
            content: [
              {
                type: "text",
                text: "Preview: your session expired. Reconnect your account and try again.",
              },
            ],
            isError: true,
          };
        }

        setLastAction(`Completed ${call.name}.`);

        if (call.name === "search_products") {
          return { content: [], ...appResult("search_products", PRODUCTS) };
        }

        if (call.name === "get_weekly_deals") {
          return { content: [], ...appResult("get_weekly_deals", MORE_DEALS) };
        }

        if (call.name === "create_shopping_list") {
          return {
            content: [],
            structuredContent: { listId: "preview-created-list" },
          };
        }

        if (call.name === "get_shopping_list") {
          return call.arguments.listId
            ? {
                content: [],
                ...appResult("create_shopping_list", listRef.current),
              }
            : {
                content: [],
                ...appResult(
                  "shopping_lists",
                  call.arguments.offset ? MORE_LISTS : listsRef.current,
                ),
              };
        }

        if (call.name === "check_shopping_list") {
          return { content: [], ...appResult("check_shopping_list", CHECK) };
        }

        if (call.name === "delete_shopping_list") {
          listsRef.current = {
            ...listsRef.current,
            lists: listsRef.current.lists.filter((list) => list.id !== call.arguments.listId),
          };

          return { content: [], ...appResult("shopping_lists", listsRef.current) };
        }

        if (call.name === "update_shopping_list") {
          listRef.current = updatePreviewList(listRef.current, call.arguments);

          return {
            content: [],
            ...appResult("create_shopping_list", listRef.current),
          };
        }

        if (call.name === "record_order") {
          return {
            content: [],
            ...appResult("record_order", {
              orderId: "preview-order",
              items: [],
              totalItems: 0,
              placedAt: new Date().toISOString(),
            }),
          };
        }

        if (call.name === "update_inventory") {
          return {
            content: [],
            ...appResult("pantry", { items: [] }),
          };
        }

        if (call.name === "add_shopping_list_to_cart") {
          return {
            content: [],
            ...appResult("add_shopping_list_to_cart", {
              outcome: "added",
              addedCount: 1,
              requestedCount: 1,
              listId: "preview-list",
              name: "Preview cart",
              items: [
                {
                  upc: "0001111042578",
                  quantity: 1,
                  modality: "PICKUP",
                },
              ],
              needsUpc: [],
              actionDetail: "Added 1 item(s) to cart",
            }),
          };
        }

        return { content: [] };
      },
      sendMessage: async () => {
        setLastAction("Asking assistant…");
        await new Promise((resolve) => {
          setTimeout(resolve, 600);
        });

        if (fail) {
          return { isError: true };
        }

        setLastAction("Message received by preview assistant.");

        return {};
      },
      updateModelContext: async () => ({}),
      getHostCapabilities: () => {},
      openLink: async () => {
        throw new Error("Preview host does not support external links");
      },
      requestDisplayMode: async ({ mode }) => ({ mode }),
    }),
    [fail, unknownCart],
  );

  const staleDeals = useMemo(
    () => ({
      ...DEALS,
      cache: { state: "stale" as const },
      warnings: [
        "The latest refresh failed. Showing saved deals; check the offer dates before shopping.",
      ],
    }),
    [],
  );

  const emptyDeals = useMemo(() => ({ ...DEALS, deals: [] }), []);

  const failedProducts = useMemo(
    () => ({
      ...PRODUCTS,
      totalProducts: 0,
      results: [
        {
          term: "Strawberries",
          failed: true,
          products: [],
        },
      ],
    }),
    [],
  );

  return (
    <>
      <div className="border-be border-border bg-muted px-4 py-3 text-sm">
        <div className="mx-auto flex max-w-4xl flex-wrap items-center gap-4">
          <strong>Local preview · sample data</strong>
          <label className="flex items-center gap-2">
            View{" "}
            <select
              aria-label="Preview view"
              value={view}
              onChange={handleView}
              className="rounded border border-border bg-background p-1"
            >
              <option value="deals">Weekly deals</option>
              <option value="stale">Stale deals</option>
              <option value="products">Products</option>
              <option value="list">Shopping list</option>
              <option value="lists">All lists</option>
              <option value="check">List check</option>
              <option value="clear">List check, all clear</option>
              <option value="empty">Empty deals</option>
              <option value="failed">Failed search</option>
              <option value="loading">Loading</option>
              <option value="error">Tool error</option>
            </select>
          </label>
          <label className="flex items-center gap-2">
            Theme{" "}
            <select
              aria-label="Preview theme"
              value={theme}
              onChange={handleTheme}
              className="rounded border border-border bg-background p-1"
            >
              <option value="light">Light</option>
              <option value="dark">Dark</option>
            </select>
          </label>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={fail} onChange={handleFail} />
            Fail actions
          </label>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={unknownCart} onChange={handleUnknownCart} />
            Unknown cart outcome
          </label>
        </div>
        <output className="mx-auto mbs-2 block max-w-4xl text-xs text-gray-500">
          {lastAction} Uses a simulated host; no account or cart is changed.
        </output>
      </div>
      <main key={view}>
        {view === "deals" && <WeeklyDealsView data={DEALS} app={app} canCallTools />}
        {view === "stale" && <WeeklyDealsView data={staleDeals} app={app} canCallTools />}
        {view === "empty" && <WeeklyDealsView data={emptyDeals} app={app} canCallTools />}
        {view === "products" && <ProductSearchView data={PRODUCTS} app={app} canCallTools />}
        {view === "failed" && <ProductSearchView data={failedProducts} app={app} canCallTools />}
        {LIST_VIEWS.has(view) && listData?.view === "create_shopping_list" && (
          <ShoppingListView data={listData} setData={setListData} app={app} canCallTools />
        )}
        {LIST_VIEWS.has(view) && listData?.view === "check_shopping_list" && (
          <ListCheckView data={listData} setData={setListData} app={app} canCallTools />
        )}
        {LIST_VIEWS.has(view) && listData?.view === "shopping_lists" && (
          <ShoppingListsView data={listData} setData={setListData} app={app} canCallTools />
        )}
        {view === "loading" && <ProductSearchSkeleton />}
        {view === "error" && (
          <ErrorDisplay message="Your session expired. Reconnect your account and ask your assistant to try again." />
        )}
      </main>
    </>
  );
}
