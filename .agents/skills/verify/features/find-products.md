# Find products

A shopper signs in, picks a store and searches it. Without a valid token, or without a linked Kroger account, the server answers with a sign-in challenge.

## Sub-features

- Sign-in challenge for no token and for an unlinked account
- Store search and preferred store
- Product search for several items, without products that are out of stock

## How to get to it (user POV)

Connect an MCP client, sign in, and ask for products: "find milk at my store".

## Driving it with the MCP Inspector

Preconditions: Doctor passed.

Try without a token, then as someone with no linked Kroger account. Both must be refused with 401.

```sh
equal "no token" "$(passed && raw_inspect --method tools/list 2>&1 | jq -r '.error.code')" auth_required
equal "Kroger not linked" "$(passed && as_shopper unlinked --method tools/list 2>&1 | jq -r '.error.code')" auth_required
equal "challenge" "$(checked_http -s -m 10 -o /dev/null -w '%{http_code} %header{www-authenticate}' -X POST "$URL/mcp" | grep -oE '^401 Bearer resource_metadata="[^"]+"')" "401 Bearer resource_metadata=\"https://$NAME.localhost:$PROXY_PORT/.well-known/oauth-protected-resource/mcp\""
```

Search before a store is chosen, then choose one and search again. The search must leave out the Fairlife milk, which is out of stock, and say that it found nothing for the second item.

```sh
new_shopper
use_tool shop_for_items '{"items":[{"name":"milk"}]}'; refused_with NOT_FOUND
use_tool search_stores '{"zipCode":"98105"}'; answer_is "stores" '[.result.structuredContent.stores[].locationId] | join(" ")' 70500847
use_tool set_preferred_store '{"storeId":"70500847"}'; answer_is "preferred store" .result.structuredContent.store.locationName "QFC - University Village"
use_tool shop_for_items '{"items":[{"name":"milk","quantity":2},{"name":"unobtainium"}]}'
answer_is "options" '[.result.structuredContent.results[] | "\(.term) x\(.quantity): \([.products[] | "\(.upc) \(.price)"] | join(", "))"] | join(" / ")' "milk x2: 0001111041700 3.99, 0001111042850 4.19 / unobtainium x1: "
```

## Gotchas

- The Inspector exits 3 for a sign-in challenge and 5 for a tool that failed.
- `--protocol-era modern` is needed: the server accepts only MCP `2026-07-28`.
- The stub finds products only for terms with `milk`. For another case, add a fixture to `test/verify/worker.ts`.
