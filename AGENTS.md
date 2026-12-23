After making changes, run `pnpm lint` and fix all errors. Run `pnpm check` (an alias for `pnpm run ci`) for [full validation](README.md#validate), about 15 seconds with Chromium cached. It generates Worker types, builds views and the Worker, checks lint, formatting and types, and runs Vitest and browser journeys. Fixtures cover Auth and Kroger. Live sign-in and real cart writes are untested.

## Views

The views use `@shadcn/lint` and the Oxforge Tailwind preset in `.oxlintrc.json`. Use component variants and badge tones for appearance; keep `className` for layout. The config documents the spacing, carousel gutter and skeleton rounding contracts. `views/shared/ui/` owns its own styles and keeps its lint exclusion.

## Scripts: native first

Before adding a script file or a package script that runs one, use the first option that works: a flag of a tool the repo already uses; that tool's config (`cloudflare.config.ts`, `vite.views.config.ts`, `drizzle.config.ts`, `oxfmt.config.ts`, `pnpm-workspace.yaml`, `vitest.config.ts`); a maintained plugin; a one-line package.json script; a Vitest test for anything that asserts. A custom script is the last resort: its first comment says which option didn't work and why, and it has a test.

## Code: libraries first

Prefer a maintained library, starting with the ones already installed, over hand-written general-purpose code. Write custom code for domain logic and glue. A PR that adds a dependency says why.

- Runtime validation → Effect Schema.
- Kroger HTTP → Effect HttpClient with the generated API types.
- D1 → Drizzle's Effect D1 driver; use @effect/sql-d1 batches when statements must commit together.

## Tests

- Add a test only for a specific behavior and a credible mistake it would catch, with an independently justified expected result.
- Test contracts, not internal structure; don't copy implementation logic into assertions or mocks.
- Never delete or weaken a failing test to make the suite pass.

## Errors

- Adapters return Effects: store ports return `StoreEffect`, Kroger clients `Effect<T, AppError>`. Typed failures are the tagged `AppError` classes in `src/errors.ts`; Promise or throwing code (`CartStore`, domain helpers) throws them directly.
- Tools pipe store calls through `storage(op)` (`tryStorage` for a Promise API, `orAppError` for a custom message) and fail with the `AppError`; `registerTool` converts it with `toMcpError` at the MCP boundary.
- An `AppError` message is model-facing: name the operation and the recovery step, and pass the raw exception or upstream payload as `cause`/`detail`. `toMcpError` logs and reports that diagnostic server-side.
