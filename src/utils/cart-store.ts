/** Cart-add journal for one user and MCP client, backed by the per-user CartOperations object. */
import type { CartOperationStore } from "../cart-operations.js";

export interface CartStore {
  operations: CartOperationStore;
}

/**
 * Operation keys are scoped to the MCP client so two clients reusing a list ID
 * cannot claim each other's cart writes.
 */
export function createCartStore(journal: CartOperationStore, clientId: string): CartStore {
  const scoped = (key: string) => JSON.stringify([clientId, key]);

  return {
    operations: {
      begin: (key, fingerprint, options) => journal.begin(scoped(key), fingerprint, options),
      complete: (key, attempt) => journal.complete(scoped(key), attempt),
      reject: (key, attempt) => journal.reject(scoped(key), attempt),
    },
  };
}
