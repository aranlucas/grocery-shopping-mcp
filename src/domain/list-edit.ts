import { notFoundError, validationError, versionConflictError } from "../errors.js";
import { MAX_LIST_ITEMS } from "./shopping-schemas.js";
import {
  hasValidPackageCount,
  PACKAGE_COUNT_MESSAGE,
  type ListStatus,
  type ShoppingList,
  type ShoppingListItem,
  type ShoppingListItemPatch,
  type StoredShoppingListItem,
} from "./shopping.js";

export interface ListEdit {
  /**
   * The version the caller last read. The edit fails if anything it touches
   * changed after that; changes to other items do not matter.
   */
  expectedVersion?: number;
  name?: string;
  status?: ListStatus;
  /** Moves the list: a household ID shares it, null makes it personal. */
  householdId?: string | null;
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

function sameItem(left: StoredShoppingListItem, right: StoredShoppingListItem) {
  return (
    left.productName === right.productName &&
    left.quantity === right.quantity &&
    left.upc === right.upc &&
    left.notes === right.notes &&
    left.price === right.price &&
    left.checked === right.checked
  );
}

/** Adding an item or checking one off cannot lose another member's work; the rest can. */
function overwrites(edit: ListEdit) {
  return (
    edit.name !== undefined ||
    edit.status !== undefined ||
    edit.householdId !== undefined ||
    Boolean(edit.remove?.length) ||
    Boolean(
      edit.change?.some(({ itemId: _itemId, checked: _checked, ...rest }) =>
        Object.values(rest).some((value) => value !== undefined),
      ),
    )
  );
}

/** Validate and apply the whole edit to one version of the list. */
export function applyListEdit(list: ShoppingList, edit: ListEdit) {
  const version = list.version + 1;
  const removed = new Set<string>();

  const requireCurrent = (what: string, changedInVersion: number) => {
    if (edit.expectedVersion !== undefined && changedInVersion > edit.expectedVersion) {
      throw versionConflictError(
        `${what} changed after version ${edit.expectedVersion}; nothing was saved. Read get_shopping_list, then retry with version ${list.version}.`,
      );
    }
  };

  const next = {
    name: edit.name ?? list.name,
    status: edit.status ?? list.status,
    householdId: edit.householdId === undefined ? list.householdId : edit.householdId,
  };

  const changesList =
    next.name !== list.name || next.status !== list.status || next.householdId !== list.householdId;

  if (list.householdId !== null && edit.expectedVersion === undefined && overwrites(edit)) {
    throw validationError(
      `This list is shared, so say which version you are editing: read get_shopping_list, then pass expectedVersion (now ${list.version}). Adding and checking off items work without it. Nothing was changed.`,
    );
  }

  if (changesList) {
    requireCurrent("This list", list.version);
  }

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

  for (const item of list.items) {
    if (removed.has(item.id)) {
      requireCurrent(`itemId=${item.id}`, item.changedInVersion ?? 0);
    }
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

    // Repeating a saved change, such as a retry after a lost reply, is not a conflict.
    if (!sameItem(current, updated)) {
      requireCurrent(`itemId=${itemId}`, current.changedInVersion ?? 0);
      updated.changedInVersion = version;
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
    list: { ...list, ...next, items: [...items, ...added], version },
    added,
    changed,
    removed: [...removed],
  };
}
