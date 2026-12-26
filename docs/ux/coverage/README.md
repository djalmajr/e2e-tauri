# Which test checks each criterion

Each journey in [`flows/`](../flows) lists its criteria. [`journeys.md`](journeys.md) says which test checks each one, or what is missing.

```sh
node tools/coverage/coverage.mjs criteria             # the counts, and what is wrong in the map
node tools/coverage/coverage.mjs criteria --missing   # what no test checks
```

- `unit` runs against stand-ins: a page made in the test, or a small process in place of the app.
- `example` runs in the real app of `examples/minimal`. CI runs it on Linux, macOS and Windows, over WebDriver and over the bridge.
- `terminal` runs the package and the CLI as a person does: `bun run test:cli`.
- `sequences` is Tear, with orders that nobody wrote.

The command compares names. That a test checks its criterion is for a person to confirm, in the review.
