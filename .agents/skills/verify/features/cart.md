# Cart

A reviewed list goes to the Kroger cart once. A retry must never add it again, and when Kroger's answer is lost the shopper must check the cart first.

## Sub-features

- Add a saved list, and retry it
- The same list with another fulfillment is refused
- A lost answer is reported as unknown and not sent again
- The shopper confirms that nothing was added, and it is sent once more

## How to get to it (user POV)

Ask the assistant to add a saved list to the cart, and approve it.

## Driving it with the MCP Inspector

Preconditions: Doctor passed.

Add a list twice. The second call must not reach Kroger.

```sh
new_shopper; use_tool set_preferred_store '{"storeId":"70500847"}'; watch_cart
use_tool create_shopping_list '{"name":"Cart","items":[{"upc":"0001111041700","productName":"Milk","quantity":2}]}'; LIST=$(answer .result.structuredContent.listId)
use_tool add_shopping_list_to_cart "$(jq -cn --arg list "$LIST" '{listId:$list}')"; answer_is "first add" .result.structuredContent.outcome added
use_tool add_shopping_list_to_cart "$(jq -cn --arg list "$LIST" '{listId:$list}')"; answer_is "retry" .result.structuredContent.outcome already_added
use_tool add_shopping_list_to_cart "$(jq -cn --arg list "$LIST" '{listId:$list,modality:"DELIVERY"}')"; refused_with CONFLICT
use_tool add_shopping_list_to_cart; answer_is "nothing to add" .result.isError true
cart_writes_are 1
grep 'KROGER PUT' "$EVIDENCE/worker.log" | tail -1
```

The last line must be `KROGER PUT /v1/cart/add {"items":[{"upc":"0001111041700","quantity":2,"modality":"PICKUP"}]}`.

Lose Kroger's answer. The stub takes the write for UPC `0000000000500` and answers 503.

```sh
new_shopper; use_tool set_preferred_store '{"storeId":"70500847"}'; watch_cart
use_tool add_shopping_list_to_cart '{"operationId":"lost","items":[{"upc":"0000000000500"}]}'; refused_with MUTATION_OUTCOME_UNKNOWN
use_tool add_shopping_list_to_cart '{"operationId":"lost","items":[{"upc":"0000000000500"}]}'; refused_with MUTATION_OUTCOME_UNKNOWN
cart_writes_are 1
```

Say that nothing was added. The server waits a minute after a lost answer, so this step takes that long. Too early, it must send nothing.

```sh
use_tool add_shopping_list_to_cart '{"operationId":"lost","items":[{"upc":"0000000000500"}],"confirmedNotAdded":true}'; refused_with MUTATION_OUTCOME_UNKNOWN; cart_writes_are 1
sleep 61; use_tool add_shopping_list_to_cart '{"operationId":"lost","items":[{"upc":"0000000000500"}],"confirmedNotAdded":true}'; refused_with MUTATION_OUTCOME_UNKNOWN; cart_writes_are 2
```

## Gotchas

- The stub loses the answer for this UPC each time, so the outcome stays unknown after the confirmed retry too. The second write is the proof.
- `worker.log` arrives after the answer. `cart_writes_are` first waits until a later request is in the log.
