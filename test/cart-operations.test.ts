import { exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cartOperationStore } from "@test/cart-operation-store.js";
import { cartItemsFingerprint, cartListItems } from "@/cart-operations.js";
import type { CartClaim, CartOperationStore } from "@/cart-operations.js";

// A Kroger cart write gives up after 10 seconds, so a claim two minutes old
// can no longer be in flight; one made a moment ago still can.
const LATER = 2 * 60_000;

type Line = { upc: string; quantity: number };

/** Journal inputs for one saved-list add, as the cart tool derives them. */
function listAdd(version: number, lines: Line[], modality: "PICKUP" | "DELIVERY" = "PICKUP") {
  const items = lines.map((line) => ({ ...line, modality }));

  return {
    fingerprint: cartItemsFingerprint(items),
    options: { list: { version, items: cartListItems(items) } },
  };
}

const MILK = [{ upc: "0001111041700", quantity: 1 }];
const MORE_MILK = [{ upc: "0001111041700", quantity: 2 }];
const EGGS = [{ upc: "0001111060903", quantity: 1 }];

async function startedAttempt(claim: Promise<CartClaim>): Promise<string> {
  const started = await claim;

  if (started.status !== "started") {
    throw new Error(`Expected a new claim, got ${started.status}`);
  }

  return started.attempt;
}

function begin(
  journal: CartOperationStore,
  { fingerprint, options }: ReturnType<typeof listAdd>,
  confirmedNotAdded = false,
) {
  return journal.begin("list:one", fingerprint, { ...options, confirmedNotAdded });
}

async function completedAdd(journal: CartOperationStore, add: ReturnType<typeof listAdd>) {
  const attempt = await startedAttempt(begin(journal, add));
  expect(await journal.complete("list:one", attempt)).toBe(true);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("cart operation journal", () => {
  it("atomically claims one writer and persists completion across stub reads", async () => {
    const journal = cartOperationStore();

    const claims = await Promise.all(
      Array.from({ length: 8 }, () => journal.begin("list:one", "milk")),
    );

    const owner = claims.find((claim) => claim.status === "started");
    expect(claims.filter((claim) => claim.status === "started")).toHaveLength(1);

    if (owner?.status !== "started") {
      throw new Error("Missing owner");
    }

    await journal.complete("list:one", owner.attempt);
    expect(await journal.begin("list:one", "milk")).toMatchObject({
      status: "completed",
    });
    expect(await journal.begin("list:one", "eggs")).toEqual({
      status: "conflict",
    });
  });

  it("does not let an old rejected attempt clear a newer claim", async () => {
    const journal = cartOperationStore();
    const first = await journal.begin("list:one", "milk");

    if (first.status !== "started") {
      throw new Error("Missing owner");
    }

    await journal.reject("list:one", first.attempt);
    const second = await journal.begin("list:one", "milk");
    expect(second.status).toBe("started");
    await journal.reject("list:one", first.attempt);
    expect(await journal.begin("list:one", "milk")).toMatchObject({
      status: "pending",
    });
    expect(await journal.complete("list:one", first.attempt)).toBe(false);
  });

  it("keeps a receipt per list version, ignoring edits that leave the cart items unchanged", async () => {
    const journal = cartOperationStore();
    await completedAdd(journal, listAdd(1, MILK));

    // Checking an item off bumps the version but asks the cart for nothing new.
    expect(await begin(journal, listAdd(2, MILK))).toMatchObject({ status: "completed" });

    // The same items for another fulfillment would add them twice.
    expect(await begin(journal, listAdd(2, MILK, "DELIVERY"))).toEqual({ status: "conflict" });

    // An edited list may be added again, and the claim says an earlier version was added.
    const edited = await begin(journal, listAdd(3, MORE_MILK));
    expect(edited).toMatchObject({ status: "started", earlierVersionAdded: true });
    await journal.complete("list:one", await startedAttempt(Promise.resolve(edited)));

    expect(await begin(journal, listAdd(3, MORE_MILK))).toMatchObject({ status: "completed" });

    // A stale read of an older version cannot add its items again.
    expect(await begin(journal, listAdd(2, MILK))).toEqual({ status: "conflict" });
  });

  it("restores the earlier receipt when Kroger rejects an edited list", async () => {
    const journal = cartOperationStore();
    await completedAdd(journal, listAdd(1, MILK));

    const attempt = await startedAttempt(begin(journal, listAdd(2, EGGS)));
    await journal.reject("list:one", attempt);

    // Reverting the edit must not add the first version's items a second time.
    expect(await begin(journal, listAdd(3, MILK))).toMatchObject({ status: "completed" });
  });

  it("releases an unconfirmed add only on the shopper's confirmation, once it cannot be in flight", async () => {
    const journal = cartOperationStore();
    const add = listAdd(1, MILK);
    const lost = await startedAttempt(begin(journal, add));

    expect(await begin(journal, add, true)).toMatchObject({ status: "pending" });

    vi.spyOn(Date, "now").mockReturnValue(Date.now() + LATER);

    expect(await begin(journal, add)).toMatchObject({ status: "pending" });

    const retry = await startedAttempt(begin(journal, add, true));
    expect(retry).not.toBe(lost);

    // A second confirmation sees the fresh claim, so a double click adds once.
    expect(await begin(journal, add, true)).toMatchObject({ status: "pending" });
    expect(await journal.complete("list:one", lost)).toBe(false);
    expect(await journal.complete("list:one", retry)).toBe(true);

    // Confirming "not added" never re-adds a completed receipt.
    expect(await begin(journal, add, true)).toMatchObject({ status: "completed" });
  });

  it("keeps an unconfirmed add blocking an edited list until the shopper confirms it", async () => {
    const journal = cartOperationStore();
    await completedAdd(journal, listAdd(1, MILK));
    await startedAttempt(begin(journal, listAdd(2, MORE_MILK)));

    expect(await begin(journal, listAdd(3, EGGS))).toMatchObject({ status: "pending" });

    vi.spyOn(Date, "now").mockReturnValue(Date.now() + LATER);

    expect(await begin(journal, listAdd(3, EGGS), true)).toMatchObject({
      status: "started",
      earlierVersionAdded: true,
    });
  });

  it("honors receipts written before versions and claim times were recorded", async () => {
    const stub = exports.CartOperations.getByName(crypto.randomUUID());
    const add = listAdd(4, MILK);

    await runInDurableObject(stub, (_instance, state) =>
      state.storage.put({
        "list:added": { status: "completed", attempt: "legacy", fingerprint: add.fingerprint },
        "list:lost": { status: "pending", attempt: "legacy", fingerprint: add.fingerprint },
      }),
    );

    expect(await stub.begin("list:added", add.fingerprint, add.options)).toMatchObject({
      status: "completed",
    });

    // Without a recorded version, an edit cannot be told apart from another modality.
    const edited = listAdd(5, EGGS);
    expect(await stub.begin("list:added", edited.fingerprint, edited.options)).toEqual({
      status: "conflict",
    });

    expect(await stub.begin("list:lost", add.fingerprint, add.options)).toMatchObject({
      status: "pending",
    });
    expect(
      await stub.begin("list:lost", add.fingerprint, { ...add.options, confirmedNotAdded: true }),
    ).toMatchObject({ status: "started" });
  });
});
