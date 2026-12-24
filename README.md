# From “what's for dinner?” to a Kroger-ready list

[![CI](https://github.com/aranlucas/grocery-shopping-mcp/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/aranlucas/grocery-shopping-mcp/actions/workflows/ci.yml)
[![MIT License](https://img.shields.io/github/license/aranlucas/grocery-shopping-mcp)](LICENSE)

![Illustration of meal planning turning fresh groceries into a checked shopping list](docs/images/readme-cover.png)

An OAuth-protected MCP server for Kroger/QFC shopping, running as a Cloudflare Worker. It searches products and weekly deals, tracks your pantry, saves shopping lists and meal plans, and adds reviewed lists to your Kroger cart. Checkout stays in Kroger.

## Connect a client

Point a remote MCP client with OAuth support at `https://ai-meal-planner-mcp.aranlucas.workers.dev/mcp`. Signing in links your Kroger account. Clients that need a local proxy can run `pnpm dlx mcp-remote <url>`.

Prices are estimates, and product data can be up to 10 minutes old. Weekly-ad prices can be older and may need a digital coupon or a minimum quantity. Confirm store, fulfillment, availability and price in Kroger before checkout.

## Run locally

Use the Node.js version in [.node-version](.node-version) and the pnpm version pinned in `package.json`.

```sh
pnpm install
pnpm db:migrate:local
pnpm start   # or `pnpm dev` to rebuild views on change
```

`pnpm start` and `pnpm dev` check [.env.schema](.env.schema) with [Varlock](https://varlock.dev) and get any secrets from the `/grocery-shopping-mcp` folder of our Infisical, using the macOS Keychain login set up in the homelab repo. Infisical must be reachable to start. Without that login, start with `NO_INFISICAL=true pnpm start`; the schema's defaults cover local development. A `.dev.vars` file (see [.dev.vars.example](.dev.vars.example)) replaces those values, so delete it to use them.

The Worker is served at `https://ai-shopping-mcp.localhost`. Sign-in needs the shared Auth Worker running with its `KrogerTokens` entrypoint and the resource `https://ai-shopping-mcp.localhost/mcp` allowed. Kroger credentials live in Auth, not here; the Kroger application needs `profile.compact`, `cart.basic:write` and `product.compact`.

`pnpm dev:views` serves the app alone at `https://views.ai-shopping-mcp.localhost/preview.html` with sample data and a fake host.

## Cart safety

- Cart adds need the shopper's approval. Adds default to `PICKUP`; a list prepared from a meal plan keeps that plan's reviewed store and modality.
- Retrying the same saved list is safe: a completed add returns its receipt. An edited list is a new version and can be added again; Kroger adds to the quantities already in the cart. For inline items, reuse one `operationId` on retries. Deduplication is per OAuth client.
- `MUTATION_OUTCOME_UNKNOWN` means Kroger may have added the items. Check the real cart first. Retry with `confirmedNotAdded: true` only if the shopper confirms they are not there.
- `CONFLICT` means this list version or `operationId` was already added with different items or fulfillment. Edit the list, or use a new `operationId` for an intentional new add.

## Deploy

Merging to `main` releases: Workers Builds runs `pnpm run deploy`, which applies pending D1 migrations before uploading.

- Keep Worker names, resource IDs and Durable Object lifecycle entries in [cloudflare.config.ts](cloudflare.config.ts) unchanged.
- Migrations must also work with the Worker that is already live. Only add; remove a column or table after no version that uses it can come back. Rolling the Worker back does not undo a migration.
- Don't add `--dry-run` to `pnpm run deploy`: it would reach only the last step, after the migrations. Use `pnpm build:worker && pnpm release:check`.
- `pnpm deploy:preview` never applies migrations. Keep it that way: a preview with a new migration fails on the new tables until its branch merges.
- **Previews share production D1, KV and Auth.** Preview writes can change real shopping data. Use the local test fixtures for write tests.

## Validate

Run `pnpm run ci` for the full pre-push check. It downloads headless Chromium on first use. On a fresh Linux machine, first run `pnpm exec e2e-web install chromium --with-deps`.
