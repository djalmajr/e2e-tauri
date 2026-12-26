---
id: run-tests
name: Run the tests
goal: open the app, run the tests and leave nothing open
start: a configured project, with the port free
result: exit 0, the count of the tests, no app open and the port free
entry: e2e run
files: [src/index.ts, src/options.ts, src/connect.ts, src/webdriver.ts, src/bridge.ts, src/lifecycle.ts, src/managed-app.ts, src/process-group.ts, src/teardown.ts]
surfaces:
  - opening:app
  - opening:launch
  - opening:attach
---

## Steps (each step is a COMMAND + the exit code and what is seen)

1. `e2e run` with the `app` option → builds and opens the app, runs the tests, exit 0.
2. `e2e run` with the `launch` option → the same, with the app opened by your command.
3. `e2e run` in `attach` mode, with the app open → exit 0, and the app stays open.
4. `e2e run` with the `app` option and the port in use → stops and says so, and does not touch the other app. With `launch`, your command has to refuse it.
5. Ctrl-C in the middle of a run → the app closes, and the port is free.

## Criteria

- **C1** With `app`, the builds run in order, the app opens, and the end closes it with everything it started.
- **C2** With `launch`, your command opens the app, and the end sends it SIGTERM, for it to close the app. On Windows, the end closes it with everything it started.
- **C3** In `attach`, the storage is clear before the first test, and the app stays open after the last.
- **C4** With `app` and a port in use, nothing is built or opened, and the message names the port.
- **C5** Ctrl-C in the middle of a run closes the app and what it started. With `launch` on macOS and Linux, your command is told, and closes the app.
- **C6** Closing the terminal in the middle of a run closes the app and what it started. With `launch` on macOS and Linux, your command is told, and closes the app.
- **C7** In any order of opening, cancelling, interrupting and ending, nothing that the engine opened is left running, and the port is free.
- **C8** An app with another title is never driven.
- **C9** With `app`, an app whose bridge listens to other machines is refused.
- **C10** `afterReady` runs on every fresh page: at the start, and after each restart or reset.
- **C11** Over WebDriver, a connection that fails for a moment is tried again: for a script, a screenshot, a resize and the opening of the session. No script runs twice or late because of it, and one that may not have arrived is an error that says so.
