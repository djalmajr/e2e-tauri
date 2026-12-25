import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { E2EConfig } from "e2e";
// Here this resolves to the package at the root of the repository. In your
// project it is a normal development dependency.
import { tauri, type TauriEngineOptions } from "e2e-tauri";

const root = import.meta.dirname;
// A port of its own, so that the app you run by hand can stay open.
const bridgePort = 9423;
// Only for the tests of this package, which run once more in a second window.
// Your project needs neither this nor tauri.second.conf.json.
const windowLabel = process.env.E2E_TAURI_WINDOW ?? "main";
const configuration = () => {
  if (windowLabel === "main") {
    return readFileSync(join(root, "src-tauri/tauri.e2e.conf.json"), "utf8");
  }
  const two = readFileSync(join(root, "src-tauri/tauri.second.conf.json"), "utf8");
  // On Linux, one incognito window keeps the page of the second from loading.
  return process.platform === "linux"
    ? two.replaceAll('"incognito": true', '"incognito": false')
    : two;
};
const binary = join(root, "src-tauri/target/debug/e2e-tauri-notes");

/** How the app is opened. A real project needs only one of these. */
function opening(): Partial<TauriEngineOptions> {
  const mode = process.env.E2E_TAURI_MODE ?? "app";
  switch (mode) {
    // The engine builds, opens and closes the app.
    case "app":
      return {
        startTimeoutMs: 900_000, // The first build is slow.
        app: {
          build: [
            {
              command: "cargo",
              args: ["build", "--manifest-path", "src-tauri/Cargo.toml"],
              env: {
                TAURI_CONFIG: configuration(),
              },
            },
          ],
          command: binary,
          env: ({ dataDir }) => ({ NOTES_DATA_DIR: dataDir }),
        },
      };
    // Your own command opens the app. Here it is the binary the `app` mode
    // built; it is often a script.
    case "launch": {
      const temporary = join(root, ".tmp");
      mkdirSync(temporary, { recursive: true });
      return {
        startTimeoutMs: 60_000,
        launch: {
          command: binary,
          env: {
            NOTES_DATA_DIR: mkdtempSync(join(temporary, "data-")),
            TAURI_WEBDRIVER_PORT: String(bridgePort),
            TAURI_MCP_BRIDGE_PORT: String(bridgePort), // Only for the bridge.
          },
        },
      };
    }
    // You open and close the app yourself, on the same port.
    case "attach":
      return { mode: "attach" };
    default:
      throw new Error(
        `E2E_TAURI_MODE must be app, launch or attach, got ${JSON.stringify(mode)}`,
      );
  }
}

export default {
  projectId: "e2e-tauri-example",
  // In CI the default is 1, and a failure that passes on the second try would
  // go unseen here.
  retries: 0,
  targets: [
    {
      name: "notes",
      engine: tauri({
        ...opening(),
        bridgePort,
        windowLabel,
        // The title in tauri.e2e.conf.json: any other app is refused. That file
        // also makes the window incognito: on macOS both apps would share their
        // localStorage otherwise, and every reset would clear yours.
        expectedTitle:
          windowLabel === "main" ? "Notes (e2e)" : "Notes (e2e), second window",
        resetOnStart: true,
        // The page sets `listening` once it follows the app's events.
        ready:
          'document.readyState === "complete" && Boolean(window.__TAURI__?.core) && document.documentElement.dataset.listening === "true"',
        // Every fresh page starts without a workspace.
        afterReady: async ({ evalJs, invoke, signal }) => {
          await invoke("open_workspace", { name: "Demo" });
          const opened =
            'document.querySelector("[role=status]")?.textContent === "Workspace: Demo"';
          while ((await evalJs(opened)) !== true) {
            await sleep(100, undefined, { signal });
          }
        },
      }),
    },
  ],
} satisfies E2EConfig;
