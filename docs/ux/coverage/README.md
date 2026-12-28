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

`tests/rules.test.ts`, in `unit`, is Tear too: rules that hold for any input. Each of these defects was planted in a copy, and the rule on its right failed:

| Planted defect | Rule that fails |
| --- | --- |
| A character of two units, as an emoji, is typed in halves; or `input` comes after `keyup` | `fill leaves the text in the field, whatever was there, and sends each character as a key` |
| A comment at the end hides what the engine adds; or only one `;` is taken from the end | `a script that is one value gives it, whatever comes after it` |
| Only `\n` counts as the end of a line | `a syntax error says its own line, whatever comes before and after it` |
| An empty key is accepted | `a key is one that the page can send, or is refused with its name` |
| `null` is taken as the answer of the page, or its height can be anything | `what the page answers to a read is a whole payload, or is refused` |

A failure prints the smallest input that shows it, and a `PBT_REPLAY=…` that runs it again.

`tests/connection.tear.ts`, in `sequences`, loses, delays and repeats the answers of a page that loads again while scripts are on their way. Each of these defects was planted in a copy, and the assertion on its right failed, with `--seed 1`:

| Planted defect | Assertion that fails |
| --- | --- |
| After a lost answer, the script is sent again instead of asked for; or the page does not remember which scripts ran | `script-runs-once` |
| A lost answer, a silence or a timeout that the plugin reports is taken as a refusal; or a script still running, as one that ended | `refusal-means-nothing-ran` |
| An outcome lost with its page is given as `null`; or an outcome is given as text, or changed | `answer-is-its-own` |
| The wait for an outcome ignores the limit of the script, or ends long before it | `settles-in-time` |
| A closed client still makes requests | `nothing-after-close` |

It does not reach a connection that fails before it opens: `tests/webdriver.test.ts` does.

`tests/lifecycle.tear.ts`, in `sequences` too, opens, cancels, interrupts and ends apps. With `--seed 1`:

| Planted defect | Assertion that fails |
| --- | --- |
| A signal reaches the command, and not what it started; an app, or a launch command, that failed to open is not ended; or an app that ignores `SIGTERM` gets no `SIGKILL` | `failed-start-leaves-nothing` |
| A launch command that ignores `SIGTERM` gets no `SIGKILL` | `nothing-left-running` |
| The port that the run held is not let go | `port-free` |
| The listeners for signals stay | `hooks-removed` |
| A port that is free counts as busy at the end | `finish-succeeds` |

`tests/reset.tear.ts`, in `sequences` too, restarts and resets the app while scripts still run, and the page saves its state or goes elsewhere by itself. With `--seed 1`:

| Planted defect | Assertion that fails |
| --- | --- |
| A reset does what a restart does; clears the storage only at once, and not as the page leaves; tries one time only; says that it cleared, whatever page it reached; or does not mark the page again as it asks for the load | `storage-is-clear` |
| A reset clears the storage of whatever site the page is at | `another-site-keeps-its-own` |
| A restart clears the storage too | `restart-keeps-the-storage` |
| The page that was asked to load again, or one that is not ready, is taken for the fresh one | `page-is-fresh` |
| A page that went elsewhere is not asked again | `page-is-where-it-opened` |

The mark is also read back before the load. Without that the model passes, for the mark that comes with the load makes up for it: `tests/engine-reads.test.ts` has the test.

When a model changes, plant them again.

The command compares names. That a test checks its criterion is for a person to confirm, in the review.

## What the tests use

The map above compares names. The measured coverage says what ran, by journey: ways to open the app, actions of a test, lines of the engine. The `coverage` job of CI joins what the unit tests, the sequences and the example used on Linux, in the same runs that test. Its summary is on the page of the run, and in the artifact `coverage-summary`.

- Read first what was never used, then the lines that never ran. Bun does not name the functions that ran, so the report shows none.
- That something ran does not say that a test checked it.
- The scripts that run in the page are not counted by line. The actions of a test stand for them.
- `sequences of Tear` ran 40 orders of each model, new ones in each run of CI: its lines can change a little from one version to the next. Bun measures only what runs in `bun test`, so `tools/sequences.test.ts` runs the models there.
- The report cannot know the build that the example used. CI builds it in the same job, from the same commit.
- CI fails when nothing was collected, or when the data, the configuration or the map is wrong. A percentage never fails it.

An exploration is recorded with the content of the files of its journey, and expires when one of them changes. `package.json` is one of `prepare-project`: walk that journey after the version is changed there.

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

`tools/coverage` comes from the `qa-workflow` skill of [djalmajr/skills](https://github.com/djalmajr/skills), at the commit in `tools/coverage/SKILL_VERSION`. To update it, copy the scripts and the template `report-surface.mjs` again, and change the commit. Do not edit them here.
