import type { Effect } from "effect";
import type { applyListEdit, ListEdit } from "../domain/list-edit.js";
import type {
  EquipmentItem,
  OrderRecord,
  PantryItem,
  PreferredLocation,
  ShoppingList,
  ShoppingListItem,
  ShoppingListItemPatch,
  ShoppingListSummary,
  StoredShoppingListItem,
} from "../domain/shopping.js";

/**
 * A storage operation. A store method only builds its Effect: all work, and
 * every failure, happens when the Effect runs. Adapters fail with their own
 * errors (or typed `AppError`s); callers give each call its model-facing
 * message with `storage(operation)`, which is why the error channel stays open.
 */
export type StoreEffect<A> = Effect.Effect<A, unknown>;

/** Durable preferred-store data scoped to one verified Kroger shopper. */
export interface PreferredLocationStore {
  get(): StoreEffect<PreferredLocation | null>;
  set(location: PreferredLocation): StoreEffect<void>;
  delete(): StoreEffect<void>;
}

/** Durable pantry data scoped to one verified Kroger shopper. */
export interface PantryStore {
  getAll(): StoreEffect<PantryItem[]>;
  add(items: PantryItem | PantryItem[]): StoreEffect<PantryItem[]>;
  remove(names: string | string[]): StoreEffect<PantryItem[]>;
  consume(items: Array<{ name: string; quantity?: number }>): StoreEffect<PantryItem[]>;
  clear(): StoreEffect<void>;
}

/** Durable kitchen-equipment data scoped to one verified Kroger shopper. */
export interface EquipmentStore {
  getAll(): StoreEffect<EquipmentItem[]>;
  add(items: EquipmentItem | EquipmentItem[]): StoreEffect<EquipmentItem[]>;
  remove(names: string | string[]): StoreEffect<EquipmentItem[]>;
  clear(): StoreEffect<void>;
}

/** Durable named shopping-list data scoped to one verified Kroger shopper. */
export interface ShoppingListStore {
  edit(listId: string, edit: ListEdit): StoreEffect<ReturnType<typeof applyListEdit>>;
  /** Fails with NOT_FOUND when the shopper is not in `householdId`. */
  create(input: {
    name: string;
    items: ShoppingListItem[];
    householdId?: string;
  }): StoreEffect<ShoppingList>;
  get(listId: string): StoreEffect<ShoppingList | null>;
  /** Personal and household lists, active ones only unless asked. */
  list(options?: { includeArchived?: boolean }): StoreEffect<ShoppingListSummary[]>;
  addItems(listId: string, items: ShoppingListItem[]): StoreEffect<StoredShoppingListItem[]>;
  updateItem(
    listId: string,
    itemId: string,
    patch: ShoppingListItemPatch,
  ): StoreEffect<StoredShoppingListItem>;
  removeItem(listId: string, itemId: string): StoreEffect<void>;
  /**
   * Deletes one list; returns what was deleted, or null when this shopper has no such list.
   * A household list can be deleted only by its creator or an owner of the household.
   */
  delete(listId: string): StoreEffect<{ id: string; name: string } | null>;
}

/** Durable completed-order history scoped to one verified Kroger shopper. */
export interface OrderHistoryStore {
  getAll(): StoreEffect<OrderRecord[]>;
  /** Inserts once per orderId; a repeat returns the stored record with created=false. */
  add(order: OrderRecord): StoreEffect<{ record: OrderRecord; created: boolean }>;
  getRecent(limit?: number): StoreEffect<OrderRecord[]>;
}

export interface InventoryChanges {
  addPantry: PantryItem[];
  /** Exact counts, applied before additions and removals. Zero removes the item. */
  setPantry: PantryItem[];
  consumePantry: Array<{ name: string; quantity?: number }>;
  addEquipment: EquipmentItem[];
  removeEquipment: string[];
}

/** Durable shopping data scoped to one verified Kroger shopper. */
export interface ShoppingStore {
  updateInventory(
    this: void,
    changes: InventoryChanges,
  ): StoreEffect<{
    pantry: PantryItem[];
    equipment: EquipmentItem[];
    unmatchedPantry: string[];
    unmatchedEquipment: string[];
  }>;
  preferredLocation: PreferredLocationStore;
  pantry: PantryStore;
  equipment: EquipmentStore;
  orderHistory: OrderHistoryStore;
  shoppingList: ShoppingListStore;
}
