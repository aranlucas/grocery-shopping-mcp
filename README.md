# From “what's for dinner?” to a Kroger-ready list

[![CI](https://github.com/aranlucas/grocery-shopping-mcp/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/aranlucas/grocery-shopping-mcp/actions/workflows/ci.yml)
[![MIT License](https://img.shields.io/github/license/aranlucas/grocery-shopping-mcp)](LICENSE)

![Illustration of meal planning turning fresh groceries into a checked shopping list](docs/images/readme-cover.png)

An OAuth-protected MCP server for Kroger/QFC shopping, running as a Cloudflare Worker. It searches products and weekly deals, tracks your pantry, saves shopping lists and meal plans, and adds reviewed lists to your Kroger cart. A bundled MCP App shows results and lets you edit them. Checkout stays in Kroger.

## Run locally

Use the Node.js version in [.node-version](.node-version) and the pnpm version pinned in `package.json`.

```sh
pnpm install
cp .dev.vars.example .dev.vars
pnpm db:migrate:local
pnpm start   # or `pnpm dev` to rebuild views on change
```

The Worker is served at `https://ai-shopping-mcp.localhost` by Portless. Sign-in needs the shared Auth Worker running with its `KrogerTokens` entrypoint; Kroger credentials live in Auth, not here. See [docs/better-auth-integration.md](docs/better-auth-integration.md).

`pnpm dev:views` serves the app alone at `https://views.ai-shopping-mcp.localhost/preview.html` with sample data and a fake host.

## Connect a client

Point a remote MCP client with OAuth support at:

```text
https://ai-meal-planner-mcp.aranlucas.workers.dev/mcp
```

Signing in links your Kroger account. Clients that need a local proxy can run `pnpm dlx mcp-remote <url>`.

## Shopping workflow

1. `search_stores`, then `set_preferred_store`.
2. `shop_for_items` (up to 10 items, 5 options each) to find products. `search_products` refines or looks up exact UPCs. Neither writes anything.
3. `create_shopping_list` with the chosen UPCs and package counts. To reuse a saved list, pass a new `name` and its `sourceListId` instead of `items`. The copy starts unchecked, drops old prices and flags pantry matches for review. Edit or rename later with `get_shopping_list` and `update_shopping_list`, and remove with `delete_shopping_list`. Pass the `version` you read as `expectedVersion` to be told (`VERSION_CONFLICT`) when what you are editing changed since, instead of overwriting it.
4. `check_shopping_list` re-reads the list at its store before you buy: current price, price change, stock and whether each item is still sold, with the new estimated total beside the saved one. It changes nothing. Items it could not read are marked unknown.
   - For unavailable or pricier items it suggests up to three similar products of a comparable size, compared by unit price. When sizes cannot be compared, it says so and suggests none.
   - Apply the swaps the shopper picks with `update_shopping_list`, or tap Swap in the app. Each swap edits only its own item and makes a new list version.
   - One check makes at most 40 Kroger requests and searches for swaps for up to 10 items, unavailable ones first.
5. `add_shopping_list_to_cart`, only after the shopper approves.

`get_households` and `manage_household` let people share lists: create a household, invite by code, join, and remove members. Pass `householdId` when creating or updating a list to share it. `get_recipes` and `save_recipe` keep recipes, personal or shared the same way. See [households, shared lists and recipes](docs/shared-library.md) for inputs, results and permissions.

`get_shopping_profile` returns the store, pantry, equipment and recent orders. `update_inventory` adds, uses up or sets exact pantry amounts, `record_order` logs a finished purchase, and `get_weekly_deals` pages through the whole current ad, or one department of it. To plan meals across conversations, use [saved meal plans](docs/meal-plans.md) (`create_meal_plan`, `get_meal_plan`, `update_meal_plan`, `prepare_meal_plan`).

Prices are estimates, and product data can be up to 10 minutes old. Deal prices come from the printed weekly ad and may need a digital coupon or a minimum quantity. If the ad cannot be read, sale prices from product search stand in, with a warning. A cached ad older than six hours is still shown while it runs, and asking for it refreshes it in the background, a part of its prices at a time, so a price can be older than that. Confirm store, fulfillment, availability and price in Kroger before checkout.

## Cart safety

- Cart adds need the shopper's approval. Adds default to `PICKUP`; a list prepared from a meal plan keeps that plan's reviewed store and modality.
- Retrying the same saved list is safe: a completed add returns its receipt instead of adding again. Receipts are kept per list version, so a list whose items were edited after an add can be added again; Kroger adds to the quantities already in the cart. For inline items, pass an `operationId` and reuse it on retries. Deduplication is per OAuth client.
- `MUTATION_OUTCOME_UNKNOWN` (`recovery: "check_cart"`) means Kroger may have added the items. Check the real Kroger cart before trying again. If the shopper confirms the items are not there, retry with `confirmedNotAdded: true`; an add that started less than a minute ago still blocks.
- `CONFLICT` means this list version or `operationId` was already added with different items or fulfillment. Retrying cannot succeed: edit the list, or use a new `operationId` for an intentional new add.
- Kroger requests time out after 10 seconds. Reads retry once on 502/503/504; cart writes never retry automatically.

## Deploy

[cloudflare.config.ts](cloudflare.config.ts) owns bindings. Keep Worker names, resource IDs and Durable Object lifecycle entries unchanged. Generate schema changes with `pnpm db:generate`.

Merging to `main` releases: Workers Builds runs `pnpm run deploy`, which builds the Worker, checks the build with a deploy dry run (`pnpm release:check`), applies pending D1 migrations, then uploads. A failed step stops the release before the next one, so the old Worker keeps running if a migration fails. The same command works locally.

- Migrations run before the new code, so they must also work with the Worker that is already live. Only add; remove a column or table after no version that uses it can come back. Rolling the Worker back does not undo a migration.
- Don't add `--dry-run` to `pnpm run deploy`: it would reach only the last step, after the migrations. Use `pnpm build:worker && pnpm release:check`.
- Preview builds run `pnpm run deploy:preview`, which never applies migrations. Keep it that way: a preview of a branch with a new migration fails on the new tables until that branch merges.

`pnpm deploy:preview` deploys a preview. `SENTRY_DSN` is optional.

**Previews share production D1, KV and Auth.** Preview writes can change real shopping data. Use the local test fixtures for write tests. Workers Builds removes a linked preview when its Git branch is deleted. Closing a PR while keeping the branch does not remove it.

## Validate

Run `pnpm run ci` for the full pre-push check. It generates Worker types and builds the views once, then checks lint, formatting, both TypeScript projects, unit tests, the Worker build, and browser journeys in parallel.

Run `pnpm exec e2e run` for the browser journeys alone. The test engine starts the preview server and downloads its pinned headless Chromium on first use. On a fresh Linux machine, install Chromium's system libraries first with `pnpm exec e2e-web install chromium --with-deps`.

Regenerate Kroger API types from `kroger/*.json` with `pnpm generate:apis`.

Working rules are in [AGENTS.md](AGENTS.md); planned work and known bugs are in [ROADMAP.md](ROADMAP.md).
