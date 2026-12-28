# e2e-tauri

Test your real Tauri 2 app with the [`e2e`](https://e2e.com) CLI.

This is an independent project. It is not made or endorsed by the authors of `e2e`, Tauri, WebdriverIO or `tauri-plugin-mcp-bridge`.

The engine drives the page inside your app's own window, through the WebDriver server that [`tauri-plugin-wdio-webdriver`](https://crates.io/crates/tauri-plugin-wdio-webdriver), from the WebdriverIO project, opens in debug builds. Your tests use the locators and assertions of any other `e2e` target, but for [a few](#limits), and can also call your Rust commands.

## Requirements

- Tauri 2.13 or newer, with `tauri-plugin-wdio-webdriver` 2. With an older Tauri 2, use [the bridge instead](#the-bridge-instead)
- `e2e` 0.26.1, exactly: the engine interface still changes between versions
- Node.js 22.22.3 or newer on 22, or 24.8 or newer
- macOS, Linux or Windows. On Windows, see [its limits](#limits).

## Install

```sh
npm install --save-dev --save-exact e2e@0.26.1
npm install --save-dev @types/node e2e-tauri
```

Each version, with what changed, is in the [releases](https://github.com/djalmajr/e2e-tauri/releases).

## Prepare the app

**1. Register the plugin in debug builds only.** Add `tauri-plugin-wdio-webdriver = "2"` to `[dependencies]` in `src-tauri/Cargo.toml`, and in `main`:

```rust
#[cfg(debug_assertions)]
let builder = builder.plugin(tauri_plugin_wdio_webdriver::init());
```

It opens a port only when `TAURI_WEBDRIVER_PORT` is set, which the engine does for the app it opens, and only for this machine. Whoever connects can run JavaScript in your app, so keep it out of releases.

**2. Allow what the engine asks.** The title and the size of the window come through the page, so the capability file of each window you test needs `"core:default"` in its permissions. A new Tauri project already has it.

**3. Give the test build its own identity,** in a `tauri.e2e.conf.json` that is merged over the normal file:

```json
{
  "productName": "My App (e2e)",
  "identifier": "com.example.my-app.e2e",
  "build": { "devUrl": null },
  "app": {
    "windows": [
      { "label": "main", "title": "My App (e2e)", "incognito": true }
    ]
  }
}
```

- **A name and an identifier of its own** let the test app live beside the one you have installed, without touching its data. What your code names by itself is still shared, such as a link scheme, a global shortcut or a saved password. If the app updates itself, give the test build other `plugins.updater.endpoints`, or it can fetch the official version.
- The **title** is how the engine recognises the test app. It refuses any other window, so a test run cannot drive the app you have open.
- **`incognito`** keeps the page's storage apart. On macOS, an app that is not in a bundle keeps `localStorage` in a folder named after its executable, so without this a reset in a test would also clear your own app's data. On Linux and Windows the `identifier` already keeps it apart. If your app has more than one window, leave `incognito` out on Linux: with it in any of them, the second window stays blank.
- **`devUrl: null`** puts the built page inside the test app. Without it, a debug build loads the page from your dev server, which is not running.
- The list of windows replaces the one in the normal file: repeat what you need from it.
- Files your app writes need their own folder too: see `dataDir` below.

**4. On macOS, keep the test window out of your way.** macOS brings every app it opens to the front, even with `"focus": false`. To keep working while the tests run, add these functions:

```rust
#[cfg(all(debug_assertions, target_os = "macos"))]
fn in_e2e_run() -> bool {
    std::env::var_os("TAURI_WEBDRIVER_PORT").is_some()
}

#[cfg(all(debug_assertions, target_os = "macos"))]
fn put_aside(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    // In points: monitors can have different scale factors.
    let corner = |m: &tauri::Monitor| {
        let scale = m.scale_factor();
        let position = m.position().to_logical::<f64>(scale);
        let size = m.size().to_logical::<f64>(scale);
        (position.x + size.width, position.y + size.height)
    };
    let monitors = window.available_monitors()?;
    let rightmost = monitors
        .iter()
        .map(corner)
        .max_by(|a, b| a.0.total_cmp(&b.0));
    if let Some((right, bottom)) = rightmost {
        window.set_position(tauri::LogicalPosition::new(right - 1.0, bottom - 2.0))?;
    }
    window.set_ignore_cursor_events(true)?;
    window.set_visible_on_all_workspaces(true)?;
    window.set_always_on_top(true)
}
```

and change how `main` starts the app:

```rust
// Instead of builder.run(...):
#[cfg(all(debug_assertions, target_os = "macos"))]
let builder = builder
    .activate_ignoring_other_apps(!in_e2e_run())
    .setup(|app| {
        use tauri::Manager;
        if in_e2e_run() {
            if let Some(window) = app.get_webview_window("main") {
                put_aside(&window)?;
            }
        }
        Ok(())
    });
#[allow(unused_mut)]
let mut app = builder
    .build(tauri::generate_context!())
    .expect("error while building the app");
#[cfg(all(debug_assertions, target_os = "macos"))]
if in_e2e_run() {
    app.set_activation_policy(tauri::ActivationPolicy::Prohibited);
}
app.run(|_, _| {});
```

- The window goes to the bottom right corner, almost all of it off the screen. The thin line that stays visible is on purpose: macOS stops drawing a page that is hidden or fully covered, and tests that wait for an animation then fail at random. Do not use `set_always_on_bottom` or hide the window.
- Keep the screen unlocked during the run. With it locked, macOS stops drawing wherever the window is.
- Tauri keeps one `setup` function. If you have one, add the `if` to it.
- To watch a run, leave this step out, or make `in_e2e_run` return `false`.

### The bridge instead

An app that cannot move to Tauri 2.13 can use [`tauri-plugin-mcp-bridge`](https://crates.io/crates/tauri-plugin-mcp-bridge) 0.13. The engine tries WebDriver first and the bridge next, so nothing changes in the configuration or in the tests. In step 4, read `TAURI_MCP_BRIDGE_PORT` instead of `TAURI_WEBDRIVER_PORT`. In place of steps 1 and 2:

- Add `tauri-plugin-mcp-bridge = "0.13"` to `[dependencies]`, and register it:

  ```rust
  #[cfg(debug_assertions)]
  let builder = {
      let port = std::env::var("TAURI_MCP_BRIDGE_PORT")
          .ok()
          .and_then(|port| port.parse().ok())
          .unwrap_or(9223);
      builder.plugin(
          tauri_plugin_mcp_bridge::Builder::new()
              .bind_address("127.0.0.1")
              .base_port(port)
              .build(),
      )
  };
  ```

  The plugin listens on every network interface unless you set `bind_address`. With the `app` option, the engine refuses to test an app that does.
- Add `"mcp-bridge:default"` to the permissions in your capability file, and set `"withGlobalTauri": true` under `app` in `tauri.conf.json`.

What is different over the bridge: it runs one script at a time, so one that keeps the page busy holds the next. One that waits for a promise only holds it for a moment, but if the page leaves meanwhile, a script that starts then can be held for up to 5 seconds. On Linux and Windows, the answer of a script or an action that sends its own page away can be lost, which fails the test although it happened. On Windows, a page behind other windows does not see itself as focused. On macOS, a screenshot brings a window that is fully covered to the front, unless the app runs with `TAURI_MCP_NO_FOREGROUND=1`.

If your app has the bridge for something else, such as an AI assistant, and WebDriver for the tests, register the bridge only when `TAURI_WEBDRIVER_PORT` is not set. In a test run, both would want the same port.

## Configure

```ts
// e2e.config.ts
import { readFileSync } from "node:fs";
import { defineConfig } from "e2e";
import { tauri } from "e2e-tauri";

export default defineConfig({
  targets: [
    {
      name: "desktop",
      engine: tauri({
        expectedTitle: "My App (e2e)",
        ready:
          "location.href !== 'about:blank' && document.readyState === 'complete'",
        app: {
          build: [
            {
              command: "cargo",
              args: ["build", "--manifest-path", "src-tauri/Cargo.toml"],
              env: {
                TAURI_CONFIG: readFileSync(
                  new URL("src-tauri/tauri.e2e.conf.json", import.meta.url),
                  "utf8",
                ),
              },
            },
          ],
          command: "src-tauri/target/debug/my-app",
          env: ({ dataDir }) => ({ MY_APP_DATA_DIR: dataDir }),
        },
      }),
    },
  ],
});
```

To check the types of this file, `package.json` needs `"type": "module"`, for `import.meta`.

If your page has a build of its own, run it first: add `{ command: "npm", args: ["run", "build"] }` before `cargo`.

```ts
// tests/notes.e2e.ts
import { expect, test as base } from "e2e";
import type { TauriFixtures } from "e2e-tauri";

const test = base.extend<TauriFixtures>();

test("adds a note", async ({ screen, tauri }) => {
  await screen.getByRole("textbox", "New note").fill("Buy milk");
  await screen.getByRole("button", "Add").tap();
  await expect(screen.getByText("Buy milk")).toBeVisible();
  expect(await tauri.invoke("list_notes")).toContain("Buy milk");
});
```

Then run `npx e2e run`. [`examples/minimal`](examples/minimal) is a complete app with its tests.

## Three ways to open the app

| Way | Who opens and closes the app | Use it when |
|---|---|---|
| `app` | The engine | You are starting out |
| `launch` | Your own command | You already have a script that opens the app |
| `mode: "attach"` | You | You want to keep the app open between runs |

### `app`

The engine refuses ports that are already in use, runs the `build` commands in order, opens the app, waits until it answers and ends it after the run, together with every process it started. While it runs it also listens on `[::1]`, on the same port, so that a second run is refused even when both start together.

- `env` can be an object, or a function that receives `dataDir`, an empty folder created for this run, and `bridgePort`.
- `TAURI_WEBDRIVER_PORT` is set for you, and `TAURI_MCP_BRIDGE_PORT` for the bridge. Change the port with `bridgePort`.
- `ports` lists other local ports the app uses, such as a dev server. They must be free before and after the run.
- The output of the builds and of the app goes to `.tmp/e2e-tauri/<time>/run.log`. The `e2e` CLI writes to `.e2e/`. Add both folders to your `.gitignore`, and to what your linter ignores.

### `launch`

```ts
launch: {
  command: "bash",
  args: ["scripts/open-app.sh"],
  readyMarker: "app is up",
  env: { TAURI_WEBDRIVER_PORT: "9323" },
  ports: [5173],
}
```

Your command must print `readyMarker` (`E2E_TAURI_READY` by default) once the app is up, stay running, and close the app when it receives SIGTERM. On Windows there is no SIGTERM: the engine ends the command and what it started. It must also refuse a port in use: here the engine only checks the ports at the end, and fails the run if one is still taken.

The engine does not prepare the app for you here. Open it with `TAURI_WEBDRIVER_PORT` equal to `bridgePort`, as above (`TAURI_MCP_BRIDGE_PORT` for the bridge), and build it with `TAURI_CONFIG` set to the content of `tauri.e2e.conf.json`.

### `attach`

The engine connects to an app that is already open on `bridgePort`, and never starts or stops a process. Build and open that app as described for `launch`.

## Options

| Option | Default | Meaning |
|---|---|---|
| `expectedTitle` | required | Exact title of the test app's window |
| `ready` | required | JavaScript expression that is truthy once the page can be tested. It cannot wait for a promise: one is never ready. A window starts on `about:blank`, so rule that page out |
| `afterReady` | none | Function that runs on every fresh page: at the start and after each restart or reset. It receives `evalJs`, `invoke` and `signal` |
| `app`, `launch` | one is required, except in `attach` | How the app is opened |
| `mode` | `"spawn"` | `"attach"` to use an app that is already open |
| `bridgePort` | `9323` | Port of the test app, over WebDriver or the bridge. 9223, the bridge's default, is refused: it belongs to the app you run by hand |
| `bridgeHost` | `"127.0.0.1"` | Host of the test app. `app` accepts only the default |
| `windowLabel` | `"main"` | Label of the window to test. Its capability file needs the permission of [step 2](#prepare-the-app) too |
| `resetOnStart` | `false` | Clear the page's storage before the first test |
| `startTimeoutMs` | `600000` | Time for the builds and the start. Once the app is open, it has at most 120 seconds of it to answer, so compile in `build`, not in `command` |
| `readyTimeoutMs` | `30000` | Time to connect, for the page to be ready, and for `afterReady`. After a reload, the page gets at most 30 seconds |
| `nodeCap` | `800` | Most elements read from one screen. Raise it for long lists |

Use `afterReady` for what every test needs, such as opening a workspace:

```ts
afterReady: async ({ invoke }) => {
  await invoke("open_workspace", { name: "Demo" });
},
```

## In a test

- `app.restart()` opens the page again at its first address and keeps its storage. `app.clearState()` also clears `localStorage` and `sessionStorage`, with what the old page saves as it leaves. What another site keeps stays, and so does the app's own storage if the app always leaves for another site as it opens, as to sign in. Neither restarts the Rust side or removes files your app wrote.
- The `tauri` fixture has `invoke(command, args)`, `evalJs(script)`, `emit(event, payload)`, `press(key)` and `resize(width, height)`.
- `tauri.emit` reaches every window of the app, as `app.emit` in Rust does.
- `tauri.resize` sets the size of the window. On macOS the page can be a title bar shorter.
- `tauri.press("Tab")` sends a key to whatever has the focus. `press` on a locator focuses that element first.
- `ControlOrMeta` is Meta on macOS and Control elsewhere.
- Taps, `hover`, `focus`, `fill`, `clear`, `press` and `selectOption` wait for an element that is `inert`, or behind an open modal `<dialog>` or an element in fullscreen, as while the dialog closes. All but `hover` also wait for one that is disabled, and `fill` and `clear` for one that is read-only, or that the page locks as it gets the focus. For one that the page unlocks only then, `focus` or tap it first. `focus` and `clear` do not look at `aria-disabled`. If it stays so for the time of the action, they fail, and the message says why.
- `fill` puts the whole value at once in a field of type `date`, `time`, `datetime-local`, `month`, `week`, `color` or `range`, in the format that HTML gives it: `2026-12-27`, `10:30`, `#ff0000`. A value that the field does not take is refused with `UNSUPPORTED_CAPABILITY`, and the field keeps the one it had. On macOS, `month` and `week` are text fields, and take any text.
- `selectOption("Green")` chooses in a `<select>` by the label, and `{ value }` or `{ index }` by those. It waits for an option that is not there yet, or is disabled. With `multiple`, the option ends as the only one chosen. A tap on an `<option>` is refused.
- The screen that an agent gets leaves out what is `inert`, or behind an open modal `<dialog>` or an element in fullscreen. A locator still finds it, so a test can check a text that is behind a dialog. `screen.tree()`, `screen.debug()` and the screen that the CLI keeps when a test fails are that of an agent, so they leave the same out.
- An element with `aria-current` shows as `[selected]` in the screen that an agent gets, unless it says its own selection. The values `date` and `time` do not count: they are today and now. `getByRole(role, { selected: true })` does not find it by that, as in a browser.
- What a `<fieldset disabled>` holds is disabled, and what its first `<legend>` holds is not. `aria-disabled="true"` holds for what is in the element too, for the roles that can be disabled. A tap on the text of a disabled button, or on the label of a disabled field, is refused as well.
- `fill` and `clear` on one line of an editor change only that line. On the editor itself, they change all of it.
- `screen.tapAt({ x, y })` taps a point of the page, such as the area around a dialog. It does not scroll.
- `app.screenshot(label)` keeps a picture of the page in the results of the test, and gives its path. The CLI takes one when a test fails, and `expect(screen).toHaveScreenshot()` compares one with a stored picture. The window can be behind others.
- Password fields do not show in a screenshot, nor do an `iframe`, `object` or `embed` whose page the engine cannot read, such as one from another origin: they are hidden while it is taken. What a component keeps in a closed shadow root does show, because the engine cannot see it.
- `evalJs` gives the value of a script that is one expression. One with more than that gives what it returns, or `null`: `evalJs("const n = 1; return n;")`.
- A script that waits for a promise, and a command of `invoke`, can take as long as the `actionTimeout` of the CLI, which is 30 seconds unless you change it. In `afterReady`, it can take what is left of `readyTimeoutMs`. The page has to stay free meanwhile: one that is busy for 4.5 seconds as a script starts fails it.
- A script with a syntax error fails before it reaches the page, and the message says the line. The syntax is that of the Node that runs the tests: Node 22 refuses some that is newer, even if the page knows it.

## Limits

- One window per target, and one worker: tests share the app and run one after another.
- These are refused with `UNSUPPORTED_CAPABILITY`: `check` and `uncheck` (`tap` the checkbox, and see `toBeChecked`), `longPress`, `dragTo`, `setInputFiles`, `app.back()` and `toBeInViewport()`.
- Actions are events sent to the page, not system input. Keys whose effect cannot be reproduced faithfully are refused with `UNSUPPORTED_CAPABILITY` instead of doing something else. So a shortcut with Control or Meta needs a handler that calls `preventDefault()` on the `keydown`, also when it did its work, and `Space` on the page, which scrolls, is refused.
- `hover` and taps send pointer events but do not turn on CSS `:hover`, so what only a `:hover` rule shows stays hidden.
- On macOS and Linux, and on Windows over the bridge, while the test window is not in front, `document.hasFocus()` is `false` and `:focus` and `:focus-visible` match nothing, so a focus ring cannot be checked. `toBeFocused()` works. After `fill` or `clear` in an editor, `document.hasFocus()` is `true` for as long as the editor keeps the focus.
- On Linux with WebKitGTK 2.54, while the test window is not the active one, a page that moves the focus by itself, with `element.focus()`, hears `focusin` and `focusout` but no `focus` and no `blur`. An action of a test sends the two that are missing.
- A tap gives a button or a checkbox the focus on macOS too, where a person's click takes the focus from the field and does not give it to them.
- The name of an element leaves out what only CSS writes, with `::before` or `::after`.
- Video, native menus, dialogs and the title bar are out of reach.
- Secret values in `fill` are not supported.
- Content of an iframe from another origin is not read.
- On Windows, the app is ended at once, without a chance to save. What a build command, or an app that closed on its own, left running is not looked for, nor is a process whose parent has already ended: the run fails only if that keeps one of the ports. A command that is a script, such as `npm`, has to go through `cmd`: `command: "cmd", args: ["/c", "npm", "run", "build"]`.
- The documentation of `e2e` asks for WSL on Windows. The tests of this package run there without it.
- If your app starts a process in a session of its own, `app` cannot end it. The run fails if that process keeps one of the ports.

## Troubleshooting

- **"port … is already in use":** a test app is still open, another run is going on, or another program uses the port. Close it, or set another `bridgePort`.
- **"title is … expected …":** the app was built without `tauri.e2e.conf.json`, or your code changes the title when it starts.
- **"no window labelled …", with "got none":** the page of the window did not load. Set `"devUrl": null` in `tauri.e2e.conf.json`, and give that file to the build in `TAURI_CONFIG`.
- **`ECONNREFUSED` in each test:** the app has ended. With `app`, the line "had already exited on its own" has its exit code and the end of its output. With `launch`, read `run.log`.
- **"window.… not allowed":** the window has no `"core:default"` in the permissions of its capability file.
- **"the bridge listens on 0.0.0.0":** set `.bind_address("127.0.0.1")`.
- **"not ready within …":** a build or the app's start took too long, and the message says which. Read `run.log`. If it was waiting for an app that is open, the plugin is not registered or uses another port.
- **"setTypeOfService EINVAL" on macOS:** a fault of some versions of Node, such as 24.20, that can end the run while the app opens or closes, mostly over the bridge. Node 24.22.3 has the fix.
- **On Linux without a desktop, such as in CI, the app takes many seconds to open each window:** Tauri asks the system for its theme, and nothing answers. Run the tests with `dbus-run-session -- xvfb-run -a npx e2e run`.
- **"ready expression never became true":** try the expression in the app's web inspector. An empty window usually means that `devUrl` is still set.

## Development

You need Bun 1.5.

```sh
bun install
bun run typecheck
bun run test
bun run build
bun run test:example   # builds and tests the real example app
bun run test:attach    # tests that build again, open before the tests
bun run test:cli       # installs the package, asks the doctor and reads a failure
```

[`VALIDATION.md`](VALIDATION.md) lists what must pass before a change is merged.

## License

[MIT](LICENSE)
