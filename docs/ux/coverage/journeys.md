# Criteria and their tests

## prepare-project

| Criterion | State | Layer | File | Test | Note |
| --- | --- | --- | --- | --- | --- |
| C1 | test | terminal | `tools/cli/cli.test.mjs` | `the packed package installs in an empty folder, and can be imported` |  |
| C2 | test | example | `examples/minimal/tests/notes.e2e.ts` | `starts with the Demo workspace open and the light theme` | The app of the example has the plugin and its own configuration |
| C3 | test | terminal | `tools/cli/cli.test.mjs` | `the doctor accepts the configuration of the example, and builds and opens nothing` |  |
| C4 | test | unit | `tests/options.test.ts` | `requires the isolated title and ready expression` |  |
| C4 | test | unit | `tests/options.test.ts` | `spawn takes exactly one of launch and app` |  |
| C5 | test | unit | `tests/options.test.ts` | `refuses the owner's bridge port 9223 with INVALID_CONFIG` |  |

## run-tests

| Criterion | State | Layer | File | Test | Note |
| --- | --- | --- | --- | --- | --- |
| C1 | test | unit | `tests/managed-app.test.ts` | `builds in order, opens, and finish ends it with its child` | macOS and Linux |
| C1 | test | unit | `tests/windows.test.ts` | `the app opens after its build, and finish ends it with what it started` | Windows |
| C2 | test | unit | `tests/lifecycle.test.ts` | `readiness on the hold line; finish SIGTERMs the script and is idempotent` | macOS and Linux |
| C2 | test | unit | `tests/windows.test.ts` | `a launch command is ended with what it started` | Windows |
| C3 | test | example | `examples/minimal/tests/notes.e2e.ts` | `starts with the Demo workspace open and the light theme` | `bun run test:attach`, on an app left with its dark theme on |
| C3 | test | example | `tools/attach/run.mjs` | `the tests closed an app that they did not open` | What the command says when it fails |
| C4 | test | unit | `tests/managed-app.test.ts` | `a busy port before the build runs nothing` |  |
| C5 | test | unit | `tests/managed-app.test.ts` | `${event} sends SIGTERM to the app and its child` | `app`, on macOS and Linux |
| C5 | test | unit | `tests/lifecycle.test.ts` | `SIGINT/SIGTERM handler forwards SIGTERM to the child (interrupt hook)` | `launch`, on macOS and Linux |
| C5 | test | unit | `tests/windows.test.ts` | `${event} ends the app with what it started` | `app`, on Windows |
| C5 | test | unit | `tests/windows.test.ts` | `${event} ends a launch command with what it started` | `launch`, on Windows |
| C6 | test | unit | `tests/managed-app.test.ts` | `ends ${count} app(s), and the runner by the same signal` | `app`, on macOS and Linux |
| C6 | gap | unit |  |  | `launch`, on macOS and Linux: the terminal tells your command by itself, and no test closes one. |
| C6 | test | unit | `tests/windows.test.ts` | `${event} ends the app with what it started` | `app`, on Windows, with SIGHUP |
| C6 | test | unit | `tests/windows.test.ts` | `${event} ends a launch command with what it started` | `launch`, on Windows, with SIGHUP |
| C7 | test | sequences | `tests/lifecycle.tear.ts` | `lifecycle` | macOS and Linux |
| C7 | gap | sequences |  |  | Windows: the apps of the model are made with what only Unix has. |
| C8 | test | unit | `tests/engine-reads.test.ts` | `after a refused init, observe throws INVALID_STATE instead of reading the refused bridge` |  |
| C9 | test | unit | `tests/managed-app.test.ts` | `another host is refused, with the fix` |  |
| C10 | test | unit | `tests/after-ready.test.ts` | `runs once on init and again after each restart and reset reload` |  |
| C11 | test | unit | `tests/webdriver.test.ts` | `with ${code} before it opens is made again, with a pause between two` |  |
| C11 | test | unit | `tests/webdriver.test.ts` | `as it asks for the outcome of a script, and loses the ${lost}, asks again` |  |
| C11 | test | unit | `tests/webdriver.test.ts` | `before a script arrives says that it may have started, and does not send it again` |  |
| C11 | test | unit | `tests/webdriver.test.ts` | `after a script that answers ${kind} ran gives its answer, and does not run it again` |  |
| C11 | test | unit | `tests/webdriver.test.ts` | `sends nothing after the time of the script is over, or after it was cancelled` |  |
| C11 | test | unit | `tests/webdriver.test.ts` | `as it asks for ${name}, and loses the ${lost}, asks again` |  |
| C11 | test | sequences | `tests/connection.tear.ts` | `connection` | macOS and Linux |

## understand-failure

| Criterion | State | Layer | File | Test | Note |
| --- | --- | --- | --- | --- | --- |
| C1 | test | unit | `tests/managed-app.test.ts` | `a failing build reports its code and output, and opens no app` |  |
| C2 | test | unit | `tests/managed-app.test.ts` | `an app that never prints the line runs out of time` | With `app`, what was waited for |
| C2 | test | unit | `tests/managed-app.test.ts` | `builds and start share one time limit` | With `app`, for how long |
| C2 | test | unit | `tests/lifecycle.test.ts` | `start timeout fails with the log tail and leaves nothing running` | With `launch` |
| C2 | test | unit | `tests/engine-reads.test.ts` | `an app that nobody opened is an error that says where, for how long, and who opens it` | With `attach` |
| C2 | test | unit | `tests/after-ready.test.ts` | `a hook past its deadline says what it was waiting for` | `afterReady` |
| C3 | test | unit | `tests/engine-reads.test.ts` | `one that never becomes true says for how long, with its last answer or its error` |  |
| C4 | test | unit | `tests/options.test.ts` | `negative control: a different title is refused (mutation guard)` |  |
| C5 | test | terminal | `tools/cli/cli.test.mjs` | `a failed assertion gives exit 1, the line of the test, and a picture of the page` |  |
| C6 | test | example | `examples/minimal/tests/notes.e2e.ts` | `a script that fails after a while says its error` |  |
| C6 | test | example | `examples/minimal/tests/notes.e2e.ts` | `a script with a syntax error fails at once, and says the line` |  |
| C7 | test | unit | `tests/readme.test.ts` | `the messages that Troubleshooting quotes are the ones the package gives` |  |

## write-test

| Criterion | State | Layer | File | Test | Note |
| --- | --- | --- | --- | --- | --- |
| C1 | test | example | `examples/minimal/tests/notes.e2e.ts` | `elements have the name and the role they have in a browser` |  |
| C1 | test | example | `examples/minimal/tests/notes.e2e.ts` | `the text of an element is all it shows, and queries find where it is` |  |
| C2 | test | example | `examples/minimal/tests/notes.e2e.ts` | `adds a note to the list and to the app's data` |  |
| C2 | test | example | `examples/minimal/tests/notes.e2e.ts` | `focus, typing and clear reach a field as a person's keys do` |  |
| C2 | test | example | `examples/minimal/tests/notes.e2e.ts` | `a field with a picker takes the whole value, or refuses it` |  |
| C2 | test | example | `examples/minimal/tests/notes.e2e.ts` | `selectOption chooses in a list, and a tap on an option is refused` |  |
| C3 | test | example | `examples/minimal/tests/notes.e2e.ts` | `a tap below the fold carries its position in the page` |  |
| C4 | test | example | `examples/minimal/tests/notes.e2e.ts` | `fill and clear act on one line of an editor, and on the whole of it` |  |
| C4 | test | example | `examples/minimal/tests/notes.e2e.ts` | `an editor that writes the page by itself gets the whole text` |  |
| C5 | test | example | `examples/minimal/tests/notes.e2e.ts` | `a tap at a point outside a dialog closes it, and Tab stays inside` |  |
| C6 | test | example | `examples/minimal/tests/notes.e2e.ts` | `adds a note to the list and to the app's data` | `invoke` |
| C6 | test | example | `examples/minimal/tests/notes.e2e.ts` | `the page follows an event sent by the test` | `emit` |
| C6 | test | example | `examples/minimal/tests/notes.e2e.ts` | `resize changes the window, and the page follows` | `resize` |
| C7 | test | example | `examples/minimal/tests/notes.e2e.ts` | `a screenshot shows the page, and nothing of a password` |  |
| C8 | test | example | `examples/minimal/tests/notes.e2e.ts` | `a restart keeps the theme and the notes` |  |
| C8 | test | example | `examples/minimal/tests/notes.e2e.ts` | `a reset clears the theme and keeps the notes` |  |
| C8 | test | example | `examples/minimal/tests/notes.e2e.ts` | `a reset ends at the first address, also from a page that goes elsewhere` | Reset |
| C8 | test | example | `examples/minimal/tests/notes.e2e.ts` | `${kind} opens the page at its first address` | Restart and reset |
| C8 | test | sequences | `tests/reset.tear.ts` | `reset` | macOS and Linux |
| C9 | test | example | `examples/minimal/tests/notes.e2e.ts` | `a disabled field takes no action` |  |
| C9 | test | example | `examples/minimal/tests/notes.e2e.ts` | `a control that is locked for a moment is waited for` |  |
| C9 | test | example | `examples/minimal/tests/notes.e2e.ts` | `a field that the page locks as it gets the focus keeps its text, and one it unlocks is filled after a tap` |  |
| C9 | test | example | `examples/minimal/tests/notes.e2e.ts` | `what is behind a dialog or inert is out of reach, until it is not` |  |
| C9 | test | unit | `tests/agent-screen.test.ts` | `observe leaves out what locate finds` | The screen of an agent |
| C9 | test | unit | `tests/out-of-reach.test.ts` | `an action waits until fullscreen ends` | Fullscreen |
| C9 | test | example | `examples/minimal/tests/notes.e2e.ts` | `what is refused reaches the test` |  |
