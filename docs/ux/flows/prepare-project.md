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
