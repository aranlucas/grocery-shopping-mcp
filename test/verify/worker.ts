// The real Worker with its external boundaries stubbed: Auth's signing key and token broker, and
// the Kroger API. Any other host answers 502, so the weekly ad is unavailable.
import { env, WorkerEntrypoint } from "cloudflare:workers";
import { z } from "zod";

export { default, CartOperations } from "../../src/index.js";

const { VERIFY_JWKS, BETTER_AUTH_JWKS_URL } = z
  .object({ VERIFY_JWKS: z.string(), BETTER_AUTH_JWKS_URL: z.string() })
  .parse(env);

const store = {
  locationId: "70500847",
  chain: "QFC",
  name: "QFC - University Village",
  address: { addressLine1: "2746 NE 45th St", city: "Seattle", state: "WA", zipCode: "98105" },
};

const product = (upc: string, description: string, regular: number, stockLevel = "HIGH") => ({
  productId: upc,
  upc,
  description,
  brand: description.split(" ")[0],
  items: [
    {
      itemId: upc,
      size: "1 gal",
      price: { regular, promo: 0 },
      fulfillment: { curbside: true, delivery: true },
      inventory: { stockLevel },
    },
  ],
});

// The last product is out of stock, so shop_for_items must leave it out.
const milk = [
  product("0001111041700", "Kroger 2% Reduced Fat Milk", 3.99),
  product("0001111042850", "Kroger Vitamin D Whole Milk", 4.19),
  product("0081121202230", "Fairlife 2% Milk", 4.79, "TEMPORARILY_OUT_OF_STOCK"),
];

// A cart add with this UPC loses Kroger's answer: the outcome is unknown.
const LOST_REPLY_UPC = "0000000000500";

async function kroger(request: Request) {
  const { pathname, search, searchParams } = new URL(request.url);

  // The log is evidence: every call in order, so a cart write that is not there never happened.
  const body = await request.text();
  console.warn(`KROGER ${request.method} ${pathname}${search} ${body}`);

  if (request.method === "PUT" && pathname === "/v1/cart/add") {
    return new Response(null, { status: body.includes(LOST_REPLY_UPC) ? 503 : 204 });
  }

  if (pathname === "/v1/locations") {
    return Response.json({ data: [store] });
  }

  if (pathname === `/v1/locations/${store.locationId}`) {
    return Response.json({ data: store });
  }

  if (pathname === "/v1/products") {
    const upcs = searchParams.get("filter.productId")?.split(",");

    if (upcs) {
      return Response.json({ data: milk.filter(({ upc }) => upcs.includes(upc)) });
    }

    return Response.json({ data: searchParams.get("filter.term")?.includes("milk") ? milk : [] });
  }

  const found = milk.find(({ upc }) => pathname === `/v1/products/${upc}`);

  return Response.json({ data: found }, { status: found ? 200 : 404 });
}

globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);

  if (request.url === BETTER_AUTH_JWKS_URL) {
    return new Response(VERIFY_JWKS);
  }

  return new URL(request.url).hostname === "api.kroger.com"
    ? kroger(request)
    : Response.json({ error: `verify stub: no fixture for ${request.url}` }, { status: 502 });
};

export class KrogerTokens extends WorkerEntrypoint {
  accessToken(subject: string) {
    return subject.startsWith("shopper-")
      ? { accessToken: "fixture", expiresAt: Date.now() + 3_600_000 }
      : null;
  }
}
