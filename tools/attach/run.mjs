// The tests of the example on an app that is already open: E2E_TAURI_MODE=attach.
// It opens the binary that the `app` mode built, leaves its dark theme on, runs
// the tests, and refuses an app that they closed. Only this mode proves
// `resetOnStart`: the others open a new incognito window, with nothing to clear.
//
//   node tools/attach/run.mjs [config of the example]
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const root = join(import.meta.dirname, "../..");
const example = join(root, "examples/minimal");
const config = process.argv[2] ?? join(example, "e2e.config.ts");
const PORT = 9423; // As in the configuration of the example.
const windows = process.platform === "win32";

const answers = () =>
  new Promise((done) => {
    const socket = createConnection({ host: "127.0.0.1", port: PORT });
    socket.once("error", () => done(false));
    socket.once("connect", () => {
      socket.destroy();
      done(true);
    });
  });

async function until(state, what) {
  for (const end = Date.now() + 60_000; (await answers()) !== state; ) {
    if (Date.now() > end) throw new Error(what);
    await sleep(100);
  }
}

const e2e = (path) => {
  const cli = join(root, "node_modules/e2e/dist/cli/bin.js");
  const { status } = spawnSync("node", [cli, "run", "--config", path], {
    env: { ...process.env, E2E_TAURI_MODE: "attach" },
    stdio: "inherit",
  });
  if (status !== 0) throw new Error(`e2e run --config ${path} ended with ${status}`);
};

if (await answers()) throw new Error(`port ${PORT} is in use: another app is open`);
mkdirSync(join(example, ".tmp"), { recursive: true });
const app = spawn(join(example, `src-tauri/target/debug/e2e-tauri-notes${windows ? ".exe" : ""}`), {
  env: {
    ...process.env,
    NOTES_DATA_DIR: mkdtempSync(join(example, ".tmp/data-")),
    TAURI_WEBDRIVER_PORT: String(PORT),
    TAURI_MCP_BRIDGE_PORT: String(PORT), // Only for the bridge.
  },
  stdio: "inherit",
});
const ended = new Promise((done, fail) => app.once("exit", done).once("error", fail));
const tooSoon = ended.then((code) => {
  throw new Error(`the app ended with ${code} as it opened`);
});
tooSoon.catch(() => {}); // It ends later too, and then nobody asks.
const endsIn = (ms) => Promise.race([ended.then(() => true), sleep(ms, false, { ref: false })]);

try {
  await Promise.race([until(true, `the app did not open port ${PORT} in 60 s`), tooSoon]);
  e2e(join(import.meta.dirname, "e2e.config.ts"));
  e2e(config);
  // An app that was told to close may take a moment.
  if (await endsIn(2_000)) throw new Error("the tests closed an app that they did not open");
} finally {
  app.kill();
  if (!(await endsIn(10_000))) app.kill("SIGKILL");
}
await until(false, `port ${PORT} is still in use after the app ended`);
