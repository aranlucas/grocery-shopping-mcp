import { and, desc, eq, sql, type SQL } from "drizzle-orm";
import { Effect } from "effect";
import {
  batchSelect,
  batchStatement,
  d1Query,
  type ShoppingDatabase,
  type BatchQuery,
} from "../db/effect-d1.js";

import type {
  EquipmentItem,
  PantryItem,
  ShoppingList,
  ShoppingListItemPatch,
} from "../domain/shopping.js";
import type { InventoryChanges, ShoppingStore } from "./shopping-store.js";

import {
  equipmentItems,
  orderHistory,
  pantryItems,
  preferredStores,
  shoppingLists,
} from "../db/schema.js";
import { applyListEdit, newListItems, type ListEdit } from "../domain/list-edit.js";

import { notFoundError, storageError } from "../errors.js";

function nameKey(name: string): string {
  return name.trim().toLowerCase();
}

function toPantryItems(rows: (typeof pantryItems.$inferSelect)[]) {
  return rows.map((row) => {
    const item: PantryItem = {
      productName: row.productName,
      quantity: row.quantity,
      addedAt: row.addedAt,
    };

    if (row.expiresAt !== null) {
      item.expiresAt = row.expiresAt;
    }

    return item;
  });
}

function toEquipmentItems(rows: (typeof equipmentItems.$inferSelect)[]) {
  return rows.map((row) => {
    const item: EquipmentItem = {
      equipmentName: row.equipmentName,
      addedAt: row.addedAt,
    };

    if (row.category !== null) {
      item.category = row.category;
    }

    return item;
  });
}

function listFromRow(row: typeof shoppingLists.$inferSelect): ShoppingList {
  const list: ShoppingList = {
    id: row.id,
    name: row.name,
    items: row.items,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    version: row.version,
  };

  if (row.fulfillment) {
    list.fulfillment = row.fulfillment;
  }

  return list;
}

/**
 * Applies writes and reads the result back in one D1 batch. D1 runs a batch
 * as a single transaction in order, so a failure leaves nothing half-written
 * and duplicate names still merge in request order.
 */
const writeThenRead = <T extends typeof pantryItems | typeof equipmentItems>(
  db: ShoppingDatabase,
  writes: BatchQuery[],
  table: T,
  where: SQL,
) => {
  const read = batchSelect(db, table, where);

  return Effect.map(
    db.$client.batch([...writes.map((query) => batchStatement(db, query)), read.statement]),
    (results) => read.mapRows(results.at(-1) ?? []),
  );
};

/** D1-backed shopping records for one authenticated Kroger shopper. */
export function createD1ShoppingStore(db: ShoppingDatabase, userId: string): ShoppingStore {
  const pantryOwner = eq(pantryItems.userId, userId);
  const equipmentOwner = eq(equipmentItems.userId, userId);

  const getPantry = () =>
    Effect.gen(function* () {
      return toPantryItems(yield* db.select().from(pantryItems).where(pantryOwner).all());
    });

  const getEquipment = () =>
    Effect.gen(function* () {
      return toEquipmentItems(yield* db.select().from(equipmentItems).where(equipmentOwner).all());
    });

  const addPantry = (entries: InventoryChanges["addPantry"]) =>
    entries.map((item) =>
      db
        .insert(pantryItems)
        .values({
          userId,
          nameKey: nameKey(item.productName),
          productName: item.productName,
          quantity: item.quantity,
          addedAt: item.addedAt,
          expiresAt: item.expiresAt ?? null,
        })
        .onConflictDoUpdate({
          target: [pantryItems.userId, pantryItems.nameKey],
          set: {
            quantity: sql`${pantryItems.quantity} + excluded.quantity`,
            addedAt: item.addedAt,
            expiresAt: sql`COALESCE(excluded.expires_at, ${pantryItems.expiresAt})`,
          },
        }),
    );

  /** A correction, not a purchase: a known item keeps its added date, and its expiry unless given. */
  const setPantry = (entries: InventoryChanges["setPantry"]) =>
    entries.map((item): BatchQuery =>
      item.quantity === 0
        ? db
            .delete(pantryItems)
            .where(
              and(
                eq(pantryItems.userId, userId),
                eq(pantryItems.nameKey, nameKey(item.productName)),
              ),
            )
        : db
            .insert(pantryItems)
            .values({
              userId,
              nameKey: nameKey(item.productName),
              productName: item.productName,
              quantity: item.quantity,
              addedAt: item.addedAt,
              expiresAt: item.expiresAt ?? null,
            })
            .onConflictDoUpdate({
              target: [pantryItems.userId, pantryItems.nameKey],
              set: {
                quantity: item.quantity,
                expiresAt: sql`COALESCE(excluded.expires_at, ${pantryItems.expiresAt})`,
              },
            }),
    );

  const consumePantry = (item: InventoryChanges["consumePantry"][number]): BatchQuery[] => {
    const owned = and(eq(pantryItems.userId, userId), eq(pantryItems.nameKey, nameKey(item.name)));

    if (item.quantity === undefined) {
      return [db.delete(pantryItems).where(owned).returning({ name: pantryItems.nameKey })];
    }

    return [
      db
        .update(pantryItems)
        .set({ quantity: sql`${pantryItems.quantity} - ${item.quantity}` })
        .where(owned)
        .returning({ name: pantryItems.nameKey }),
      db.delete(pantryItems).where(and(owned, sql`${pantryItems.quantity} <= 0`)),
    ];
  };

  const addEquipment = (entries: InventoryChanges["addEquipment"]) =>
    entries.map((item) =>
      db
        .insert(equipmentItems)
        .values({
          userId,
          nameKey: nameKey(item.equipmentName),
          equipmentName: item.equipmentName,
          category: item.category ?? null,
          addedAt: item.addedAt,
        })
        .onConflictDoUpdate({
          target: [equipmentItems.userId, equipmentItems.nameKey],
          set: {
            category: sql`COALESCE(excluded.category, ${equipmentItems.category})`,
            addedAt: item.addedAt,
          },
        }),
    );

  const removeEquipment = (entries: InventoryChanges["removeEquipment"]) =>
    entries.map((name) =>
      db
        .delete(equipmentItems)
        .where(and(eq(equipmentItems.userId, userId), eq(equipmentItems.nameKey, nameKey(name))))
        .returning({ name: equipmentItems.nameKey }),
    );

  const getListRow = (listId: string) =>
    db
      .select()
      .from(shoppingLists)
      .where(and(eq(shoppingLists.id, listId), eq(shoppingLists.userId, userId)))
      .get();

  const editList = (listId: string, edit: ListEdit) =>
    Effect.gen(function* () {
      for (let attempt = 0; attempt < 5; attempt++) {
        // Each retry must read the version written by the preceding attempt.
        const row = yield* getListRow(listId);

        if (!row) {
          return yield* Effect.fail(notFoundError(`No shopping list ${listId}.`));
        }

        const changed = yield* Effect.try({
          try: () => applyListEdit(listFromRow(row), edit),
          catch: (cause) => cause,
        });

        const updatedAt = new Date().toISOString();

        const updated = yield* db
          .update(shoppingLists)
          .set({
            name: changed.list.name,
            items: changed.list.items,
            updatedAt,
            version: sql`${shoppingLists.version} + 1`,
          })
          .where(
            and(
              eq(shoppingLists.id, listId),
              eq(shoppingLists.userId, userId),
              eq(shoppingLists.version, row.version),
            ),
          )
          .run();

        if (updated.meta.changes === 1) {
          return { ...changed, list: { ...changed.list, updatedAt } };
        }
      }

      return yield* Effect.fail(
        storageError("Shopping list changed concurrently. Retry the edit."),
      );
    });

  const getOrders = (limit: number) =>
    Effect.gen(function* () {
      const rows = yield* db
        .select({ record: orderHistory.record })
        .from(orderHistory)
        .where(eq(orderHistory.userId, userId))
        .orderBy(desc(orderHistory.placedAt))
        .limit(limit)
        .all();

      return rows.map((row) => row.record);
    });

  return {
    updateInventory: (changes) =>
      d1Query(
        Effect.gen(function* () {
          const writes: BatchQuery[] = [
            ...setPantry(changes.setPantry),
            ...addPantry(changes.addPantry),
          ];

          // Only the first statement reports a match. A depleted row also gets cleaned up.
          const pantryIndexes = changes.consumePantry.map((item) => {
            const index = writes.length;
            writes.push(...consumePantry(item));

            return index;
          });

          writes.push(...addEquipment(changes.addEquipment));
          const equipmentStart = writes.length;
          writes.push(...removeEquipment(changes.removeEquipment));

          // D1 commits the changes and reads both snapshots in one transaction.
          const pantry = batchSelect(db, pantryItems, pantryOwner);
          const equipment = batchSelect(db, equipmentItems, equipmentOwner);

          const results = yield* db.$client.batch([
            ...writes.map((query) => batchStatement(db, query)),
            pantry.statement,
            equipment.statement,
          ]);

          return {
            unmatchedPantry: changes.consumePantry
              .filter((_, i) => !results[pantryIndexes[i]].length)
              .map(({ name }) => name),
            unmatchedEquipment: changes.removeEquipment.filter(
              (_, i) => !results[equipmentStart + i].length,
            ),
            pantry: toPantryItems(pantry.mapRows(results.at(-2) ?? [])),
            equipment: toEquipmentItems(equipment.mapRows(results.at(-1) ?? [])),
          };
        }),
      ),
    preferredLocation: {
      get: () =>
        d1Query(
          Effect.gen(function* () {
            const row = yield* db
              .select()
              .from(preferredStores)
              .where(eq(preferredStores.userId, userId))
              .get();

            return row
              ? {
                  locationId: row.locationId,
                  locationName: row.locationName,
                  address: row.address,
                  chain: row.chain,
                  setAt: row.setAt,
                }
              : null;
          }),
        ),
      set: (location) =>
        d1Query(
          Effect.gen(function* () {
            yield* db
              .insert(preferredStores)
              .values({
                userId,
                locationId: location.locationId,
                locationName: location.locationName,
                address: location.address,
                chain: location.chain,
                setAt: location.setAt,
              })
              .onConflictDoUpdate({
                target: preferredStores.userId,
                set: {
                  locationId: location.locationId,
                  locationName: location.locationName,
                  address: location.address,
                  chain: location.chain,
                  setAt: location.setAt,
                },
              })
              .run();
          }),
        ),
      delete: () =>
        d1Query(
          Effect.gen(function* () {
            yield* db.delete(preferredStores).where(eq(preferredStores.userId, userId)).run();
          }),
        ),
    },
    pantry: {
      getAll: () => d1Query(getPantry()),
      add: (items) =>
        d1Query(
          Effect.gen(function* () {
            const entries = Array.isArray(items) ? items : [items];

            const writes = addPantry(entries);

            return toPantryItems(yield* writeThenRead(db, writes, pantryItems, pantryOwner));
          }),
        ),
      remove: (names) =>
        d1Query(
          Effect.gen(function* () {
            const writes = (Array.isArray(names) ? names : [names]).map((name) =>
              db
                .delete(pantryItems)
                .where(and(eq(pantryItems.userId, userId), eq(pantryItems.nameKey, nameKey(name)))),
            );

            return toPantryItems(yield* writeThenRead(db, writes, pantryItems, pantryOwner));
          }),
        ),
      consume: (items) =>
        d1Query(
          Effect.gen(function* () {
            const writes = items.flatMap(consumePantry);

            return toPantryItems(yield* writeThenRead(db, writes, pantryItems, pantryOwner));
          }),
        ),
      clear: () =>
        d1Query(
          Effect.gen(function* () {
            yield* db.delete(pantryItems).where(eq(pantryItems.userId, userId)).run();
          }),
        ),
    },
    equipment: {
      getAll: () => d1Query(getEquipment()),
      add: (items) =>
        d1Query(
          Effect.gen(function* () {
            const entries = Array.isArray(items) ? items : [items];

            const writes = addEquipment(entries);

            return toEquipmentItems(
              yield* writeThenRead(db, writes, equipmentItems, equipmentOwner),
            );
          }),
        ),
      remove: (names) =>
        d1Query(
          Effect.gen(function* () {
            const writes = removeEquipment(Array.isArray(names) ? names : [names]);

            return toEquipmentItems(
              yield* writeThenRead(db, writes, equipmentItems, equipmentOwner),
            );
          }),
        ),
      clear: () =>
        d1Query(
          Effect.gen(function* () {
            yield* db.delete(equipmentItems).where(eq(equipmentItems.userId, userId)).run();
          }),
        ),
    },
    shoppingList: {
      create: ({ name, items }) =>
        d1Query(
          Effect.gen(function* () {
            const id = `list_${crypto.randomUUID().replaceAll("-", "")}`;
            const createdAt = new Date().toISOString();
            const storedItems = newListItems(items);
            yield* db
              .insert(shoppingLists)
              .values({
                id,
                userId,
                name,
                items: storedItems,
                createdAt,
                updatedAt: createdAt,
                version: 1,
              })
              .run();

            return {
              id,
              name,
              items: storedItems,
              createdAt,
              updatedAt: createdAt,
              version: 1,
            };
          }),
        ),
      get: (listId) =>
        d1Query(
          Effect.gen(function* () {
            const row = yield* getListRow(listId);

            return row ? listFromRow(row) : null;
          }),
        ),
      list: () =>
        d1Query(
          Effect.gen(function* () {
            return yield* db
              .select({
                id: shoppingLists.id,
                name: shoppingLists.name,
                itemCount: sql<number>`json_array_length(${shoppingLists.items})`,
                version: shoppingLists.version,
                updatedAt: shoppingLists.updatedAt,
              })
              .from(shoppingLists)
              .where(eq(shoppingLists.userId, userId))
              .orderBy(desc(shoppingLists.updatedAt))
              .all();
          }),
        ),
      edit: (listId, edit) => d1Query(editList(listId, edit)),
      addItems: (listId, add) =>
        d1Query(
          Effect.gen(function* () {
            return (yield* editList(listId, { add })).added;
          }),
        ),
      updateItem: (listId, itemId, patch: ShoppingListItemPatch) =>
        d1Query(
          Effect.gen(function* () {
            return (yield* editList(listId, { change: [{ itemId, ...patch }] })).changed[0];
          }),
        ),
      removeItem: (listId, itemId) =>
        d1Query(
          Effect.gen(function* () {
            yield* editList(listId, { remove: [itemId] });
          }),
        ),
      delete: (listId) =>
        d1Query(
          Effect.gen(function* () {
            const deleted = yield* db
              .delete(shoppingLists)
              .where(and(eq(shoppingLists.id, listId), eq(shoppingLists.userId, userId)))
              .returning({ id: shoppingLists.id, name: shoppingLists.name })
              .get();

            return deleted ?? null;
          }),
        ),
    },
    orderHistory: {
      getAll: () => d1Query(getOrders(50)),
      getRecent: (limit = 10) => d1Query(getOrders(limit)),
      add: (order) =>
        d1Query(
          Effect.gen(function* () {
            const inserted = yield* db
              .insert(orderHistory)
              .values({
                id: order.orderId,
                userId,
                record: order,
                placedAt: order.placedAt,
              })
              .onConflictDoNothing()
              .returning({ id: orderHistory.id })
              .all();

            if (inserted.length > 0) {
              return { record: order, created: true };
            }

            const [existing] = yield* db
              .select({ record: orderHistory.record })
              .from(orderHistory)
              .where(and(eq(orderHistory.userId, userId), eq(orderHistory.id, order.orderId)))
              .all();

            if (!existing) {
              return yield* Effect.fail(
                new Error(`Order ${order.orderId} conflicted but could not be read`),
              );
            }

            return { record: existing.record, created: false };
          }),
        ),
    },
  };
}
