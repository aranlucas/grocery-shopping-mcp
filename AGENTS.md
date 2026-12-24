After making changes, run `pnpm lint` and fix all errors, then `pnpm check` for [full validation](README.md#validate) (about 15 seconds with Chromium cached). Fixtures cover Auth and Kroger; live sign-in and real cart writes are untested.

- **Views:** use component variants and badge tones for appearance; keep `className` for layout. `.oxlintrc.json` documents the spacing, carousel gutter and skeleton rounding contracts. `views/shared/ui/` owns its own styles and keeps its lint exclusion.
- **Scripts:** before adding a script, use a flag, config or maintained plugin of a tool already here, a one-line package.json script, or a Vitest test for anything that asserts. A custom script is the last resort: its first comment says which option didn't work and why, and it has a test.
- **Libraries:** prefer a maintained library, starting with those installed, over hand-written general-purpose code. Write custom code for domain logic and glue. A PR that adds a dependency says why. Validation uses Effect Schema, Kroger HTTP uses Effect HttpClient with the generated API types, and D1 uses Drizzle's Effect driver; use `@effect/sql-d1` batches when statements must commit together.

## Tests

- Add a test only for a specific behavior and a credible mistake it would catch, with an independently justified expected result.
- Test contracts, not internal structure; don't copy implementation logic into assertions or mocks.
- Never delete or weaken a failing test to make the suite pass.

## Errors

- Adapters return Effects that fail with the tagged `AppError` classes in `src/errors.ts`; Promise or throwing code throws them directly.
- Tools pipe store calls through `storage(op)` (`tryStorage` for a Promise API, `orAppError` for a custom message). `registerTool` converts failures with `toMcpError` at the MCP boundary.
- An `AppError` message is model-facing: name the operation and the recovery step, and pass the raw exception or upstream payload as `cause`/`detail`, which is logged server-side only.
