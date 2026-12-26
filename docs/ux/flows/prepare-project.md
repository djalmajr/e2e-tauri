---
id: prepare-project
name: Prepare a project for tests
goal: install the package and make the app ready to be tested
start: a Tauri 2 app without end-to-end tests
result: "`e2e doctor` accepts the configuration"
entry: README.md
files: [README.md, package.json, src/options.ts]
no_surfaces: [opening, action, fixture]
---

## Steps (each step is a COMMAND or a FILE + what is seen)

1. Run the two install commands of the README → exit 0, and `import("e2e-tauri")` works.
2. Add the plugin and `tauri.e2e.conf.json` to the app, as the README says → the app still builds.
3. Write `e2e.config.ts` from the example of the README → `e2e doctor` accepts it.
4. Leave out a required option, or set the port 9223 → the run stops before opening the app, and names the option.

## Criteria

- **C1** The published package installs in an empty folder, and `import("e2e-tauri")` works.
- **C2** An app with the plugin and a `tauri.e2e.conf.json` of its own builds, and the tests find its page.
- **C3** `e2e doctor` accepts a right configuration, and does not open the app.
- **C4** A required option left out stops the run before the app opens, and the message names it.
- **C5** The port 9223, of the app that is run by hand, is refused.
