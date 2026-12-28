# Validation

## Scope

Every change to the package, the example or the CI. It adds to the review of the change by someone other than its author; it does not replace it.

## Preconditions

- Bun 1.5.0: `bun --version`
- Node.js 22.22.3 or newer on 22, or 24.8 or newer: `node --version`
- For the example: Rust and the [system libraries of Tauri 2](https://v2.tauri.app/start/prerequisites/), port 9423 free and, on macOS, the screen unlocked: a locked screen stops the page, and the test about animations fails
- `bun install --frozen-lockfile` done

## Test layers

- unit: `bun run test`
- integration: covered: unit — `tests/managed-app.test.ts`, `tests/process-group.test.ts` and `tests/lifecycle.test.ts` start real processes, and `bun run test:sequences` opens, cancels and ends apps, loses the answers of a page, and resets one that goes elsewhere, in random orders (macOS and Linux)
- contract: `bun run typecheck`
- e2e: `bun run build && bun run test:example`
- mutation: manual: for each rule the change adds, remove the rule in a copy and see a named test fail
- coverage: manual: the `coverage` job of CI says what the unit tests, the sequences and the example used on Linux, in the same runs that test; CI fails when nothing was collected, and never for a percentage ([how to read it](docs/ux/coverage/README.md))
- criteria: `node tools/coverage/coverage.mjs criteria`

## Items

1. (required) `bun run typecheck` passes.
2. (required) `bun run test` passes, and no process it started is left.
3. (required) `bun run build && bun run typecheck:example` passes.
4. (required) `bun run test:example` passes on macOS, Linux and Windows, and port 9423 is free afterwards. CI runs it over WebDriver in the `app` and `launch` modes and in the second window of an app with two (`E2E_TAURI_WINDOW=second`, in the `app` mode), on an app that is already open (`bun run test:attach`, over both), and over the bridge (`E2E_TAURI_PLUGIN=bridge`) in the `app` mode, in each of the two windows. What a change adds works over both.
5. (required) Each rule the change adds has a test that fails without it.
6. When `resetOnStart` or the connection changes: `bun run test:attach` passes. It opens the app that `test:example` built, turns its dark theme on by its button, runs the tests on it, and sees that the app stays open. Only this mode proves `resetOnStart`: the others open an incognito window that has nothing to clear.
7. When opening or closing the app changes, the connection over WebDriver, or a restart or a reset: `bun run test:sequences` passes with four seeds (`--seed 1` to `4`; `./node_modules/.bin/tear test` takes the `--replay` of a failure). For opening and closing, then interrupt a run with Ctrl-C, and close the terminal of another. The app closes and port 9423 is free both times.
8. (required) `node tools/coverage/coverage.mjs criteria` exits 0: each criterion of [`docs/ux/flows`](docs/ux/flows) has a test in [the map](docs/ux/coverage/journeys.md), or a note of what is missing. When what a journey promises changes, so do its criteria.
9. (required) `bun run test:cli` passes: the package installs in an empty folder, the doctor accepts the example, and a failure says where to look.
10. When the README changes: every command and snippet in it was run as written.

## Evidence

The output of the CI run on the exact commit, and the command, exit code and counts of each item run by hand, in the pull request.

## Results

- PASS: ran and passed.
- FAIL: ran and failed.
- NOT RUN: could run, and did not.
- BLOCKED: a precondition is missing; the item names which.

The overall result is the worst of the items, in this order: FAIL, BLOCKED, NOT RUN, PASS. A command that exits 0 without running any test is NOT RUN.

## What this does not prove

- That what ran was checked: the coverage says what no test uses, by journey (`docs/ux/flows`), and not that a result was right.
- Windows, by hand: CI runs the example and most unit tests there. Three files of tests need Unix, and `tests/windows.test.ts` stands for them.
- Windows: CI does not repeat item 7, which passed on x64 and ARM, in the `app` and `launch` modes, with a real console of the classic kind. In Windows Terminal, on x64 and in both modes, closing it, killing it and Ctrl-C ended everything too. No test sees that no console window opens.
- WebKitGTK other than the 2.52 of CI. In 2.54, a window that is not the active one leaves out `focus` and `blur` (#70). The example passed there once, by hand, over WebDriver and over the bridge.
- Fullscreen of an element (`requestFullscreen()`) in a real app: what a person can reach then was measured with real clicks in headless WebKit and Chromium, and the unit tests hold the engine to it.
- Apps other than the example: large pages or a dev server on `ports`.
- Versions of `e2e` or of the plugins other than the ones locked here.
