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
