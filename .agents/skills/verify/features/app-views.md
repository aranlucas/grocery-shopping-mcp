# App views

The tools return views that an MCP client shows in a frame. The Worker serves one HTML file for all of them. `preview.html` shows the same components with sample data and a fake host.

## Sub-features

- The view resource is the built file
- Shopping list: change a quantity, add to the cart, unknown cart outcome
- List check and swap
- Phone width and dark theme

## How to get to it (user POV)

In a client that shows MCP Apps, ask for deals, products or a saved list. While developing, run `pnpm dev:views`.

## Driving it with playwright-cli

Preconditions: Doctor passed.

Read the view as a client does. It must be the built file, not the error page.

```sh
new_shopper; inspect_view() { as_shopper "$SHOPPER" --method resources/read --uri ui://shopping-app | jq -j '.result.contents[0].text'; }
passed && inspect_view > "$EVIDENCE/view.html" && cmp "$EVIDENCE/view.html" "$COPY/dist/views/mcp-app.html" && echo "ok view matches the build"
```

Change a quantity. When the action fails, the old quantity must come back.

```sh
open_preview list; act resize 1280 900
quantity() { read_page '() => document.querySelector("[aria-label=\"Quantity of Fresh organic strawberries\"]").textContent'; }
press_button 'Increase quantity of Fresh organic strawberries'; shows 'Completed update_shopping_list'; equal "quantity" "$(quantity)" 3
tick 'Fail actions'; press_button 'Increase quantity of Fresh organic strawberries'; shows 'session expired'; equal "quantity after a failure" "$(quantity)" 3
act screenshot --filename=list-desktop.png
```

Lose the cart confirmation. The view must warn, and must not offer the same button again.

```sh
open_preview list; tick 'Unknown cart outcome'; press_button 'Add 3 items to cart'
shows 'confirmation was lost'; shows 'Check Kroger cart'; hides 'Add 3 items to cart'; shows 'Add again'
act resize 390 844; act screenshot --filename=unknown-phone.png --full-page
```

Check the list and swap an item, in the dark theme at phone width. No view may scroll sideways.

```sh
open_preview check; act select "getByRole('combobox', { name: 'Preview theme' })" dark; shows '3 to review'
act click "getByRole('button', { name: /^Swap: Fresh organic strawberries/ })"; shows '2 to review'; shows 'Replaces Fresh organic strawberries'
act screenshot --filename=check-phone-dark.png --full-page
for view in deals products list lists check empty failed; do open_preview $view; equal "$view scrolls sideways by" "$(read_page '() => document.documentElement.scrollWidth - innerWidth')" 0; done
open_preview deals; shows 'Fresh Strawberries'; act screenshot --filename=deals-phone.png --full-page
act resize 1280 900; act screenshot --filename=deals-desktop.png
errors=$(pw --raw console error) && equal "page errors" "$(printf '%s\n' "$errors" | grep '^\[ERROR\]' | grep -v favicon)" "" || { echo "FAILED: browser console"; false; }
```

Open the five screenshots.

## Gotchas

- `open_preview` loads the page again, so each step starts from the sample data.
- The preview shows the source; the resource step checks the built file that clients get.
