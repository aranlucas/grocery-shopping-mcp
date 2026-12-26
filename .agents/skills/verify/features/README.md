# Feature map

| Feature                               | Run it for a change to                                         |
| ------------------------------------- | -------------------------------------------------------------- |
| [Find products](find-products.md)     | sign-in, tokens, stores, product search                        |
| [Shopping lists](shopping-lists.md)   | list tools, price check, swaps, households and sharing         |
| [Cart](cart.md)                       | adding to the Kroger cart, retries, the cart Durable Object    |
| [Meal plans](meal-plans.md)           | pantry, recipes, meal plans, the list made from a plan         |
| [App views](app-views.md)             | anything in `views/`, the view resource, its build             |

**Before each file:** Launch from [SKILL.md](../SKILL.md), Helpers below, then Doctor from the skill, in the same shell. The files run in any order and more than once.

**Proof:** a step counts when its `ok` line shows the expected value. A line that starts with `FAILED:` or `STOP` is a finding. An `ok` line about the cart comes from the log of the Kroger stub, not from the tool's own answer.

## Helpers

```sh
passed() { [ -n "$CHECKED" ] || { echo "STOP: Doctor has not passed" >&2; return 1; }; }
checked_http() { passed && clean_env curl -q "$@"; }
equal() { passed || return 1; [ "$2" = "$3" ] && echo "ok $1: $2" || { echo "FAILED: $1 is '$2', not '$3'"; return 1; }; }
raw_inspect() { clean_env "$RUN/cli/node_modules/.bin/mcp-inspector" --cli --server-url "$URL/mcp" --stored-auth-only --protocol-era modern --format json "$@"; }
as_shopper() { local token; token=$(cat "$COPY/.cloudflare/verify/$1.token") && [ -n "$token" ] && shift && raw_inspect --header "Authorization: Bearer $token" "$@"; }
new_shopper() { passed && SHOPPERS=$((SHOPPERS + 1)) && [ -f "$COPY/.cloudflare/verify/shopper-$SHOPPERS.token" ] && SHOPPER=shopper-$SHOPPERS || { SHOPPER=; echo "STOP: no new shopper; launch again"; return 1; }; }
use_tool() {
  local args=$2 exit_code; passed && [ -n "$SHOPPER" ] || { echo "STOP: run new_shopper first"; return 1; }
  rm -f "${RUN:?}/answer.json" || return 1
  as_shopper "$SHOPPER" --method tools/call --tool-name "$1" --tool-args-json "${args:-$NOTHING}" > "$RUN/answer.json" 2> "$RUN/error.txt"; exit_code=$?
  { echo "== $SHOPPER $1 $args -> exit $exit_code"; cat "$RUN/answer.json" "$RUN/error.txt"; } >> "$EVIDENCE/tools.log"; return $exit_code
}
NOTHING='{}'
answer() { passed && jq -r "$1" "$RUN/answer.json"; }
answer_is() { equal "$1" "$(answer "$2" 2>&1)" "$3"; }
refused_with() { answer_is "refused" '.result | "\(.isError) \(.structuredContent.error.code)"' "true $1"; }
watch_cart() { passed && CART_FROM=$(wc -l < "$EVIDENCE/worker.log"); }
cart_writes_are() {
  local i flushed=; ZIP=$((ZIP + 1)); use_tool search_stores "{\"zipCode\":\"$ZIP\"}" || { echo "FAILED: search_stores"; return 1; }
  for i in $(seq 40); do tail -n +$((CART_FROM + 1)) "$EVIDENCE/worker.log" | grep -q "zipCode[^&]*=$ZIP" && flushed=1 && break; sleep 0.25; done
  equal "log is complete" "$flushed" 1 && equal "cart writes" "$(tail -n +$((CART_FROM + 1)) "$EVIDENCE/worker.log" | grep -c 'KROGER PUT /v1/cart/add')" "$1"
}
raw_browser() { (cd "${EVIDENCE:?}" && clean_env "$RUN/cli/node_modules/.bin/playwright-cli" -s="${RUN##*/}" "$@"); }
pw() { passed && raw_browser "$@"; }
act() { local out; out=$(pw --raw "$@" 2>&1) || { echo "FAILED: $*"; echo "$out" | head -8; return 1; }; }
read_page() { local result; result=$(pw --raw eval "$1") && printf '%s\n' "$result" | jq -er 'if . == false then "false" else . end'; }
press_button() { act click "getByRole('button', { name: '$1', exact: true })"; }
tick() { act click "getByRole('checkbox', { name: '$1' })"; }
open_preview() { act goto "$VIEWS/preview.html" && act select "getByRole('combobox', { name: 'Preview view' })" "$1"; }
shows() { act run-code "async page => { await page.getByText('$1').first().waitFor({ timeout: 10000 }); }" && echo "ok shows: $1"; }
hides() { act run-code "async page => { await page.getByRole('button', { name: '$1' }).first().waitFor({ state: 'detached', timeout: 10000 }); }" && echo "ok no button: $1"; }
```

`use_tool NAME JSON` calls a tool as the current shopper; `answer` reads its last result with `jq`, and `tools.log` keeps them all. `new_shopper` switches to someone with a linked Kroger account and no data, so the features run in any order. `cart_writes_are` counts what reached the Kroger stub since `watch_cart`. Any `FAILED:` line is a finding.
