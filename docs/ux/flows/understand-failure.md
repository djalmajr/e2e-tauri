---
id: understand-failure
name: Understand why a run failed
goal: know what to fix without reading the code of the package
start: a run that failed
result: the message names the cause, and says where to look
entry: the output of `e2e run`
files: [src/index.ts, src/options.ts, src/connect.ts, src/webdriver.ts, src/screenshot.ts, src/bridge.ts, src/lifecycle.ts, src/managed-app.ts, README.md]
surfaces:
  - opening:app
  - opening:launch
  - opening:attach
---

## Steps (each step is a FAILURE + what is seen)

1. With `app`, the app does not build → the end of its output, and the path of `run.log`.
2. The app opens and never becomes ready → what was being waited for, and for how long.
3. With `launch` or `attach`, another app answers on the port → the title that was found and the one that was expected.
4. An assertion fails → exit 1, the line of the test, and the trace in `.e2e/results`, with a screenshot of the page as it was.
5. Look in "Troubleshooting" of the README for a port in use, a wrong title or an app that is not ready → it says what to do.

## Criteria

- **C1** A build that fails says its code, the end of its output, and where `run.log` is.
- **C2** An app that never becomes ready says what was waited for, and for how long.
- **C3** A page where `ready` never becomes true says so, and gives its last error.
- **C4** Another app on the port gives the title that was found and the one that was expected.
- **C5** A failed assertion gives exit 1, the line of the test, and a picture of the page in `.e2e/results`.
- **C6** A script that fails says its error, and one with a syntax error says the line.
- **C7** Each message that "Troubleshooting" of the README quotes is one that the package gives.
