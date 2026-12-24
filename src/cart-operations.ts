import { DurableObject } from "cloudflare:workers";

import type { KrogerApi, KrogerRequestCounter } from "./services/kroger/request-limit.js";

/**
 * A pending add whose outcome is unknown stays blocked until the shopper
 * confirms it is not in the Kroger cart. A Kroger write gives up after 10
 * seconds, so a claim older than this can no longer be in flight.
 */
export const UNCONFIRMED_ADD_RELEASE_MS = 60_000;

export type CartOperation = {
  status: "pending" | "completed";
  attempt: string;
  fingerprint: string;
  /** Saved-list version this add was made from; absent for inline items and older entries. */
  listVersion?: number;
  /** The list's UPCs and package counts without fulfillment, to tell an edit from a modality change. */
  listItems?: string;
  /** When this attempt was claimed; absent on entries written before it was recorded. */
  claimedAt?: number;
  /** The completed receipt a pending newer list version replaces, restored if Kroger rejects it. */
  replaced?: CartOperation;
};

export type CartReceiptItem = {
  upc: string;
  quantity: number;
  modality: "PICKUP" | "DELIVERY";
};

export type CartClaim =
  | { status: "pending"; attempt: string; fingerprint: string }
  | { status: "completed"; attempt: string; fingerprint: string }
  | {
      status: "started";
      attempt: string;
      fingerprint: string;
      /** An earlier version of the same list was already added to the cart. */
      earlierVersionAdded?: boolean;
    }
  | { status: "conflict" };

export type CartClaimOptions = {
  /** For a saved list: its version and `cartListItems` of what is being added. */
  list?: { version: number; items: string };
  /** The shopper checked the Kroger cart and the earlier unconfirmed add is not there. */
  confirmedNotAdded?: boolean;
};

type KrogerUsage = { day: string; count: number };

export interface CartOperationStore {
  begin(key: string, fingerprint: string, options?: CartClaimOptions): Promise<CartClaim>;
  complete(key: string, attempt: string): Promise<boolean>;
  reject(key: string, attempt: string): Promise<void>;
}

export function cartItemsFingerprint(items: readonly CartReceiptItem[]) {
  return JSON.stringify(
    items.map(({ upc, quantity, modality }) => ({
      upc,
      quantity,
      modality,
    })),
  );
}

/** What a list asks the cart for, ignoring fulfillment. */
export function cartListItems(items: readonly CartReceiptItem[]) {
  return JSON.stringify(items.map(({ upc, quantity }) => ({ upc, quantity })));
}

/**
 * One journal per user, one receipt per list or inline operation. A retry, or
 * a list edit that leaves the cart items unchanged (checking items off),
 * returns the existing receipt instead of adding again. A newer list version
 * with different items may be added once the earlier add is confirmed. Other
 * differences, such as another modality or different inline items for the
 * same operationId, are a conflict. A pending add never expires into
 * permission to retry: only the shopper's "not added" confirmation releases
 * it, once it can no longer be in flight.
 *
 * It also counts the user's Kroger requests, because it is the one place that
 * sees all of them. Rate Limiting bindings count per Cloudflare location and
 * for at most a minute, so they cannot hold a daily limit.
 */
export class CartOperations
  extends DurableObject<Env>
  implements CartOperationStore, KrogerRequestCounter
{
  async countKrogerRequest(api: KrogerApi, limit: number): Promise<boolean> {
    // Journal keys are JSON arrays, so this name cannot be one.
    const key = `kroger-requests:${api}`;
    const day = new Date(Date.now()).toISOString().slice(0, 10);

    return this.ctx.storage.transaction(async (txn) => {
      const usage = await txn.get<KrogerUsage>(key);
      const count = usage?.day === day ? usage.count : 0;

      if (count >= limit) {
        return false;
      }

      await txn.put(key, { day, count: count + 1 } satisfies KrogerUsage);

      return true;
    });
  }

  async begin(
    key: string,
    fingerprint: string,
    { list, confirmedNotAdded = false }: CartClaimOptions = {},
  ): Promise<CartClaim> {
    return this.ctx.storage.transaction(async (txn) => {
      const claim = async (replaced?: CartOperation): Promise<CartClaim> => {
        const attempt = crypto.randomUUID();

        const operation: CartOperation = {
          status: "pending",
          attempt,
          fingerprint,
          claimedAt: Date.now(),
        };

        if (list) {
          operation.listVersion = list.version;
          operation.listItems = list.items;
        }

        if (replaced) {
          operation.replaced = replaced;
        }

        await txn.put(key, operation);

        return replaced
          ? { status: "started", attempt, fingerprint, earlierVersionAdded: true }
          : { status: "started", attempt, fingerprint };
      };

      const decide = async (existing: CartOperation | undefined): Promise<CartClaim> => {
        if (!existing) {
          return claim();
        }

        const sameItems = existing.fingerprint === fingerprint;

        // Receipts written before versions were recorded cannot show an edit.
        const editedList =
          list !== undefined &&
          existing.listVersion !== undefined &&
          existing.listItems !== undefined &&
          list.version > existing.listVersion &&
          list.items !== existing.listItems;

        if (!sameItems && !editedList) {
          return { status: "conflict" };
        }

        if (existing.status === "completed") {
          return sameItems
            ? { status: "completed", attempt: existing.attempt, fingerprint: existing.fingerprint }
            : claim(existing);
        }

        const inFlight =
          existing.claimedAt !== undefined &&
          Date.now() - existing.claimedAt < UNCONFIRMED_ADD_RELEASE_MS;

        if (!confirmedNotAdded || inFlight) {
          return {
            status: "pending",
            attempt: existing.attempt,
            fingerprint: existing.fingerprint,
          };
        }

        // The shopper confirmed this attempt never reached the cart, so the
        // last confirmed receipt, if any, decides what may be added now.
        if (existing.replaced) {
          await txn.put(key, existing.replaced);
        } else {
          await txn.delete(key);
        }

        return decide(existing.replaced);
      };

      return decide(await txn.get<CartOperation>(key));
    });
  }

  async complete(key: string, attempt: string): Promise<boolean> {
    return this.ctx.storage.transaction(async (txn) => {
      const operation = await txn.get<CartOperation>(key);

      if (!operation || operation.attempt !== attempt) {
        return false;
      }

      const { replaced: _replaced, ...completed } = operation;
      await txn.put(key, { ...completed, status: "completed" } satisfies CartOperation);

      return true;
    });
  }

  /** Only called for a definitive upstream rejection, never a lost response. */
  async reject(key: string, attempt: string): Promise<void> {
    await this.ctx.storage.transaction(async (txn) => {
      const operation = await txn.get<CartOperation>(key);

      if (operation?.status !== "pending" || operation.attempt !== attempt) {
        return;
      }

      if (operation.replaced) {
        await txn.put(key, operation.replaced);
      } else {
        await txn.delete(key);
      }
    });
  }
}
