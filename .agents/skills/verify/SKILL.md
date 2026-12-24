---
name: verify
description: Verify grocery-shopping-mcp by running the Worker locally and calling its real MCP tools (store, product search, shopping lists, cart) against a stubbed Kroger, then driving the MCP App views in a browser. Use before shipping a change to tools, cart safety, auth, storage or views; skip for docs-only or test-only changes.
---

# Verify grocery-shopping-mcp

`pnpm check` covers the suites. This drives the real Worker over MCP with a throwaway D1. `test/verify/` supplies fake tokens and stubs Kroger, Auth's signing key and Auth's Kroger token RPC, so no cart is real. Run everything from the repository root in one shell.

## Launch

Ports 5320 and 4173 must be free; two runs cannot share them.

```sh
OUT=$(mktemp -d); STATE=.cloudflare/verify; rm -rf $STATE
pnpm build:views
pnpm exec cf d1 migrations apply 7a03710e-48aa-445c-832d-fb14197e064b --local --persist-to $STATE --dir ./migrations --pattern './migrations/{*.sql,*/migration.sql}'
pnpm exec vite -c test/verify/vite.config.ts > $OUT/vite.log 2>&1 & VITE=$!
curl -s --retry 40 --retry-delay 1 --retry-connrefused http://127.0.0.1:5320/.well-known/oauth-protected-resource/mcp
AUTH="Authorization: Bearer $(cat $STATE/shopper-token)"
inspect() { npx -y @modelcontextprotocol/inspector@2.20.0 --cli --server-url http://127.0.0.1:5320/mcp --stored-auth-only --protocol-era modern --format json "$@"; }
call() { inspect --header "$AUTH" --method tools/call --tool-name "$1" --tool-args-json "$2"; }
```

Ready when the metadata names `https://127.0.0.1:5320/mcp`. Each start signs new tokens, valid for an hour. `--protocol-era modern` is required: the server accepts only MCP `2026-07-28`.

## Drive the tools

```sh
inspect --method tools/list
inspect --header "Authorization: Bearer $(cat $STATE/unlinked-token)" --method tools/list
inspect --header "$AUTH" --method tools/list --strict
call shop_for_items '{"items":[{"name":"milk"}]}'
call search_stores '{"zipCode":"98105"}'
call set_preferred_store '{"storeId":"70500847"}'
call shop_for_items '{"items":[{"name":"milk","quantity":2},{"name":"unobtainium"}]}'
inspect --header "$AUTH" --method tools/call --tool-name shop_for_items --app-info
inspect --header "$AUTH" --method resources/read --uri ui://shopping-app > $OUT/view.json
jq -r '.result.contents[0].text | length' $OUT/view.json
grep -c 'Failed to load view' $OUT/vite.log
```

Expect exit **3** without a token and for a shopper with no linked Kroger account, **0** for the listing, and **5** (`NOT_FOUND`) for shopping before a store is set. The next search returns two milks, leaves out the out-of-stock one, and reports no results for `unobtainium`. `--app-info` shows `hasApp: true`. The view is hundreds of kilobytes of HTML, with 0 load failures.

## Check a list and swap

Milk was saved below today's price, and the Fairlife milk is out of stock.

```sh
LIST=$(call create_shopping_list '{"name":"Check","items":[{"upc":"0001111042850","productName":"Whole milk","quantity":2,"price":3.99},{"upc":"0081121202230","productName":"Fairlife milk"},{"productName":"Herbs"}]}' | grep -o 'list_[0-9a-f]\{32\}' | head -1)
call check_shopping_list "{\"listId\":\"$LIST\"}" | tee $OUT/check.json
ITEM=$(jq -r '.result.structuredContent.items[1].id' $OUT/check.json)
call update_shopping_list "{\"listId\":\"$LIST\",\"change\":[{\"itemId\":\"$ITEM\",\"replacesUpc\":\"0081121202230\",\"upc\":\"0001111041700\",\"productName\":\"Kroger 2% Reduced Fat Milk\",\"price\":3.99}]}"
call check_shopping_list "{\"listId\":\"$LIST\"}"
```

Expect `price_up`, `out_of_stock` with one swap that saves $0.80, and `needs_match`. After the swap, the second item is `available` and the others are unchanged. No cart write is logged.

## Share a list

`$STATE/partner-token` is a second linked shopper. As the shopper, create a household and an invite with `manage_household`, and a list with that `householdId`. The partner must get `NOT_FOUND` for the list before joining, open and edit it after, and get `NOT_FOUND` again as soon as the shopper removes them.

## Try to break the cart

A cart write must never happen twice. `0000000000500` makes the stub accept the write and lose the reply.

```sh
LIST=$(call create_shopping_list '{"name":"Verify","items":[{"upc":"0001111041700","productName":"Milk","quantity":2}]}' | grep -o 'list_[0-9a-f]\{32\}' | head -1)
call add_shopping_list_to_cart "{\"listId\":\"$LIST\"}"
call add_shopping_list_to_cart "{\"listId\":\"$LIST\"}"
call add_shopping_list_to_cart "{\"listId\":\"$LIST\",\"modality\":\"DELIVERY\"}"
call add_shopping_list_to_cart '{"operationId":"lost","items":[{"upc":"0000000000500"}]}'
call add_shopping_list_to_cart '{"operationId":"lost","items":[{"upc":"0000000000500"}]}'
call add_shopping_list_to_cart '{}'
grep 'KROGER CART PUT' $OUT/vite.log
```

Expect the first add to succeed and its retry to say `already_added`. Then four exits of **5**: `CONFLICT` for the changed modality, `MUTATION_OUTCOME_UNKNOWN` for both lost replies, and a validation error. The log must hold exactly **two** cart writes. For a new Kroger case, add a fixture to `test/verify/worker.ts`.

## Drive the views

```sh
pnpm exec vite --config vite.views.config.ts --host 127.0.0.1 --port 4173 --strictPort > $OUT/views.log 2>&1 & VIEWS=$!
curl -s -o /dev/null --retry 20 --retry-delay 1 --retry-connrefused http://127.0.0.1:4173/preview.html
pw() { (cd $OUT && npx -y @playwright/cli@latest -s=grocery "$@"); }
pw open http://127.0.0.1:4173/preview.html
pw screenshot --filename=deals.png
pw select "getByRole('combobox', { name: 'Preview view' })" list
pw click "getByRole('checkbox', { name: 'Unknown cart outcome' })"
pw click "getByRole('button', { name: 'Add 3 items to cart' })"
pw find "confirmation was lost"
pw snapshot
pw screenshot --filename=unknown.png
pw console
```

After an unknown outcome the view must warn and replace the add button with "Check Kroger cart" and "Not in cart? Add again". The only console error is the missing favicon. Look at both screenshots. Pick your view in the "Preview view" combobox; "Fail actions" makes every action fail.

## Clean up

```sh
pw close; kill $VITE $VIEWS; rm -rf $STATE
```

## Report

Give each command, its exit code and the output that proves the change. If launch failed, quote `$OUT/vite.log`. State that Kroger and Auth were stubbed; real sign-in, live Kroger data and the deployed Worker stay unverified. Against a real account, `add_shopping_list_to_cart` changes the user's Kroger cart and needs their explicit go-ahead.
