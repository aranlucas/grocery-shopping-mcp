# Roadmap

## Now

- **Import from Pantry Pulse and Janella Cookbook:** build a list from the Pantry Pulse shopping queue or a saved recipe's ingredients.

## Next

- **Find savings on the whole list:** the list check suggests swaps only for unavailable or pricier items. Offer cheaper swaps for items whose price has not changed too.
- **Delete my data:** one tool that erases all of your pantry, lists, plans, orders and cart history.

## Later

- **Shop by aisle:** sort a saved list by aisle at your preferred store.
- **Share meal plans with my household:** lists and recipes can be shared; meal plans are still personal.

## Known bugs

- Weekly-deal warnings pass raw upstream error text (URLs, response bodies) to the model and the shared cache. Ad and catalog text outside `shop_for_items` is not marked as untrusted data.
- `get_shopping_list` with no arguments, and the pantry and equipment reads, return every row with no limit.
- Removing or replacing a meal leaves its ingredient decisions in the plan; if the ingredient returns with the same amount, it shows as already reviewed.
- No per-shopper rate limit: one shopper can use up the shared Kroger API quota.
