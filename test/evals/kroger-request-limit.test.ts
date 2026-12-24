/** Kroger limits requests per app, not per shopper, so one shopper must not be able to use them all. */
import { exports } from "cloudflare:workers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  DEFAULT_STORE_ID,
  installKrogerFetchStub,
  type KrogerFetchStub,
} from "@test/evals/harness.js";
import { call, person, refusal } from "@test/evals/people.js";
import { AUTH_ISSUER } from "@/auth-issuer.js";
import { authIdentity } from "@/services/better-auth.js";
import { DAILY_REQUEST_LIMITS, type KrogerApi } from "@/services/kroger/request-limit.js";

let kroger: KrogerFetchStub;

beforeEach(() => {
  kroger = installKrogerFetchStub();
});

afterEach(() => {
  kroger.restore();
});

function productRequests() {
  return vi
    .mocked(fetch)
    .mock.calls.filter(([input]) => new Request(input).url.includes("/v1/products")).length;
}

/** Counts requests as if the shopper had already sent them today, leaving `left` of them. */
async function useUp(subject: string, api: KrogerApi, left = 0) {
  const usage = exports.CartOperations.getByName(authIdentity(AUTH_ISSUER, subject).id);
  const limit = DAILY_REQUEST_LIMITS[api];

  await Promise.all(
    Array.from({ length: limit - left }, () => usage.countKrogerRequest(api, limit)),
  );
}

it("stops one shopper at the daily limit and keeps serving another", async () => {
  const heavy = await person("heavy");
  const other = await person("other");
  await useUp(heavy.subject, "products", 4);

  await call(heavy.client, "search_products", {
    storeId: DEFAULT_STORE_ID,
    terms: ["one", "two", "three", "four", "five", "six"],
  });
  expect(productRequests()).toBe(4);

  const refused = await heavy.client.callTool({
    name: "search_products",
    arguments: { storeId: DEFAULT_STORE_ID, terms: ["one more"] },
  });

  expect(refused.structuredContent).toMatchObject({
    error: { code: "API_ERROR", recovery: "retry_later" },
  });
  expect(JSON.stringify(refused.content)).toContain("00:00 UTC");

  // What needs no new Kroger request still works for the limited shopper.
  await call(heavy.client, "get_shopping_profile", {});
  await call(other.client, "search_products", {
    storeId: DEFAULT_STORE_ID,
    terms: ["something new"],
  });
});

it("leaves a refused cart add free to retry, because nothing reached the cart", async () => {
  const { subject, client } = await person("cart");
  await useUp(subject, "cart");

  const add = {
    storeId: DEFAULT_STORE_ID,
    operationId: "dinner",
    items: [{ upc: "0001111041700", quantity: 1 }],
  };

  // A claim left pending would answer the second try with MUTATION_OUTCOME_UNKNOWN.
  expect(await refusal(client, "add_shopping_list_to_cart", add)).toBe("API_ERROR");
  expect(await refusal(client, "add_shopping_list_to_cart", add)).toBe("API_ERROR");
  expect(kroger.cartPuts).toHaveLength(0);
});
