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

## What the tests use

The map above compares names. The measured coverage says what ran, by journey: ways to open the app, actions of a test, lines of the engine. The `coverage` job of CI joins what the unit tests and the example used on Linux, in the same runs that test. Its summary is on the page of the run, and in the artifact `coverage-summary`.

- Read first what was never used, then the lines. Bun does not name the functions that ran, so the report shows none, and its list of those that never ran is always empty.
- That something ran does not say that a test checked it.
- The scripts that run in the page are not counted by line. The actions of a test stand for them.
- The sequences of Tear are not measured yet.
- The report cannot know the build that the example used. CI builds it in the same job, from the same commit.
- CI fails when nothing was collected, or when the data, the configuration or the map is wrong. A percentage never fails it.

After each version, run CI on its tag, and commit the page of `coverage-summary` in this folder, as `summary.md`:

```sh
gh workflow run ci.yml --ref <tag>
gh run download <run> --name coverage-summary
```

By hand, the same measurement opens the example app several times:

```sh
node tools/coverage/coverage.mjs run
node tools/coverage/coverage.mjs report --missing
```

`tools/coverage` comes from the `ux-flows` skill of [djalmajr/skills](https://github.com/djalmajr/skills), at the commit in `tools/coverage/SKILL_VERSION`. To update it, copy the scripts and the template `report-surface.mjs` again, and change the commit. Do not edit them here.
