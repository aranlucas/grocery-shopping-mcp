# Roadmap

## Now

- **Reuse last week's list:** copy a saved list into a new one, with items already in the pantry flagged for review.
- **Check a list before the cart:** refresh a saved list's prices and stock at the store, and flag out-of-stock items before adding to cart.

## Next

- **Swap to a cheaper option:** for any list item, suggest cheaper same-size products at the store and apply the ones you approve.
- **Import from Pantry Pulse and Janella Cookbook:** build a list from the Pantry Pulse shopping queue or a saved recipe's ingredients.
- **Delete my data:** one tool that erases all of your pantry, lists, plans, orders and cart history.

## Later

- **Shop by aisle:** sort a saved list by aisle at your preferred store.
- **Share with my household:** invite another person to see and edit the same lists and plans.

## Known bugs

- A failed print-ad fetch caches the weaker search-based deals as fresh until the ad week ends.
- Weekly-deal warnings pass raw upstream error text (URLs, response bodies) to the model and the shared cache. Ad and catalog text outside `shop_for_items` is not marked as untrusted data.
- `get_shopping_list` with no arguments, and the pantry and equipment reads, return every row with no limit.
- Removing or replacing a meal leaves its ingredient decisions in the plan; if the ingredient returns with the same amount, it shows as already reviewed.
- `update_inventory` reports "used or removed N pantry items" even when no names matched.
- `update_shopping_list` accepts fractional package counts that the cart add then rejects.
- No per-shopper rate limit: one shopper can use up the shared Kroger API quota.
