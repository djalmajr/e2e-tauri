/**
 * Experiment (issue 48): one app per transport, the same questions to both.
 * bun tools/experiment/probe.ts [folder for the screenshots]
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join, resolve } from "node:path";
import { TauriBridgeClient } from "../../src/bridge.ts";
import { readerScript } from "../../src/reader.ts";
import { WebDriverClient } from "../../src/webdriver.ts";

const root = resolve(import.meta.dirname, "../../examples/minimal");
const binary = join(
  root,
  `src-tauri/target/debug/e2e-tauri-notes${process.platform === "win32" ? ".exe" : ""}`,
);
const out = resolve(process.argv[2] ?? join(root, ".tmp/probe"));
mkdirSync(out, { recursive: true });
const PORT = 9423;
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const open = () =>
  new Promise<boolean>((done) => {
    const socket = createConnection({ host: "127.0.0.1", port: PORT });
    socket.on("connect", () => (socket.destroy(), done(true)));
    socket.on("error", () => done(false));
  });
const until = async (check: () => Promise<boolean>, ms: number) => {
  const started = performance.now();
  while (performance.now() - started < ms) {
    if (await check().catch(() => false)) return Math.round(performance.now() - started);
    await sleep(20);
  }
  throw new Error(`gave up after ${ms} ms: ${check}`);
};
const outcome = async (ask: Promise<unknown>) => {
  const started = performance.now();
  const said = await ask.then(
    (value) => JSON.stringify(value)?.slice(0, 90),
    (err: Error) => `${err.constructor.name}: ${err.message.slice(0, 140)}`,
  );
  return `${said} (${Math.round(performance.now() - started)} ms)`;
};
const spread = (times: number[]) => {
  const sorted = times.toSorted((a, b) => a - b);
  const at = (share: number) => sorted[Math.floor((sorted.length - 1) * share)]!.toFixed(1);
  return `median ${at(0.5)} ms, 95% ${at(0.95)} ms, worst ${at(1)} ms`;
};

// In this order, neither is always the one that finds the system warm.
for (const [round, transport] of (["bridge", "webdriver", "webdriver", "bridge"] as const).entries()) {
  const say = (name: string, what: unknown) =>
    console.log(`${round + 1} | ${transport} | ${name} | ${what}`);
  if (await open()) throw new Error(`port ${PORT} is in use`);
  const opened = performance.now();
  const sinceOpened = () => `${Math.round(performance.now() - opened)} ms`;
  const app = Bun.spawn([binary], {
    env: {
      ...process.env,
      E2E_TAURI_TRANSPORT: transport,
      TAURI_MCP_BRIDGE_PORT: String(PORT),
      NOTES_DATA_DIR: mkdtempSync(join(out, "data-")),
    },
    stdout: "ignore",
    stderr: "ignore",
  });
  try {
    await until(open, 30_000);
    say("since the app was opened: port", sinceOpened());
    const Client = transport === "webdriver" ? WebDriverClient : TauriBridgeClient;
    const page = await Client.connect("127.0.0.1", PORT, 5_000);
    say("since the app was opened: connected", sinceOpened());
    const ready = 'document.documentElement.dataset.listening === "true"';
    await until(async () => (await page.evalJs(ready)) === true, 30_000);
    say("since the app was opened: page ready", sinceOpened());
    say("windows", JSON.stringify(await page.listWindows()));
    for (const [name, script, count] of [
      ["1 + 1", "1 + 1", 200],
      ["the reader", readerScript(5_000), 200],
    ] as const) {
      const times: number[] = [];
      for (let i = 0; i < count; i++) {
        const started = performance.now();
        await page.evalJs(script);
        times.push(performance.now() - started);
      }
      say(`${count} times ${name} (${script.length} characters)`, spread(times));
    }
    if (round > 1) {
      page.close();
      continue;
    }
    const together = performance.now();
    const answers = await Promise.all(Array.from({ length: 50 }, (_, i) => page.evalJs(`${i}`)));
    say("50 at once", `${answers.every((value, i) => value === i)} in ${Math.round(performance.now() - together)} ms`);
    for (const size of [100_000, 5_000_000]) {
      say(`an answer of ${size} characters`, await outcome(page.evalJs(`"x".repeat(${size})`).then((value) => (value as string).length)));
    }
    const later = (ms: number) => `new Promise((done) => setTimeout(() => done("done"), ${ms}))`;
    say("a script of 8 s, limit 12 s", await outcome(page.evalJs(later(8_000), 12_000)));
    say("a script of 3 s, limit 1 s", await outcome(page.evalJs(later(3_000), 1_000)));
    say("the next read after a timeout", await outcome(page.evalJs("1")));
    say("an error of the page", await outcome(page.evalJs('(() => { throw new TypeError("no"); })()')));
    say("a syntax error", await outcome(page.evalJs("(() => { ( })()", 2_000)));
    say("the next read after a syntax error", await outcome(page.evalJs("1")));
    say("undefined, null, nested", await outcome(page.evalJs("[undefined, null, { a: [1.5, true] }]")));
    say("accents", await outcome(page.evalJs('"ação 🎄"')));
    say("focus", await outcome(page.evalJs("[document.hasFocus(), document.visibilityState]")));
    const sizes = `(async () => {
      const ask = (what) => window.__TAURI_INTERNALS__.invoke("plugin:window|" + what, { label: "main" });
      const of = ({ width, height }) => width + "x" + height;
      return "outer " + of(await ask("outer_size")) + ", inner " + of(await ask("inner_size"))
        + ", scale " + (await ask("scale_factor")) + ", page " + innerWidth + "x" + innerHeight;
    })()`;
    say("sizes", await outcome(page.evalJs(sizes)));
    for (const [width, height] of [[620, 540], [480, 640]] as const) {
      say(`resize to ${width}x${height}`, await outcome(page.resize(width, height)));
      await sleep(1_000);
      say("sizes", await outcome(page.evalJs(sizes)));
    }
    if (page instanceof WebDriverClient) {
      const png = Buffer.from(await page.screenshot(), "base64");
      const file = join(out, `${process.platform}-${process.arch}.png`);
      writeFileSync(file, png);
      say("screenshot", `${png.readUInt32BE(16)}x${png.readUInt32BE(20)}, ${png.length} bytes, ${file}`);
      const more = await outcome(page.screenshot().then((text) => text.length));
      say("one more screenshot", more);
      say("answers of a page that was asked twice", page.repeated);
    }
    page.close();
  } finally {
    app.kill();
    await app.exited;
    say("port free after the app ended", `${await until(async () => !(await open()), 5_000)} ms`);
  }
}
