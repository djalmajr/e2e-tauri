import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { tauri } from "../src/index.ts";
import { HIDE_SCRIPT, SHOW_SCRIPT } from "../src/screenshot.ts";
import { FakeEl, installFakeDom, serveFakePage } from "./fake-dom.ts";

/** A PNG header says 960x1280: two image pixels for each of the page. */
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000003c0000005000806000000", "hex");

/** What the page answers, in order, and what the engine asked for. */
interface Page {
  readonly asked: string[];
  hidden: number;
  /** Password fields of each tree read; the last one repeats. */
  secure: number[];
  /** The answers of `SHOW_SCRIPT`; the last one repeats. */
  safe: unknown[];
  screenshot: () => Response | Promise<Response>;
}

let dir = "";
let server: ReturnType<typeof Bun.serve>;
let page: Page;

const next = <T>(answers: T[]): T => (answers.length > 1 ? answers.shift()! : answers[0]!);

/** The outcome of a script, as the engine reads it from either plugin. */
function answer(script: string): unknown {
  if (script === HIDE_SCRIPT) {
    page.asked.push("hide");
    return page.hidden;
  }
  if (script === SHOW_SCRIPT) {
    page.asked.push("show");
    return next(page.safe);
  }
  if (script.includes("__e2eTauriNextId")) {
    page.asked.push("tree");
    const field = { ref: { id: "p", revision: "" }, role: "textbox", states: { secure: true } };
    const group = { ref: { id: "g", revision: "" }, role: "group", children: Array(next(page.secure)).fill(field) };
    return { nodes: [group], viewport: { width: 480, height: 640 }, location: "/", truncated: false };
  }
  if (script.includes("getEntriesByType") || script.includes("location.host")) return "tauri://localhost";
  return true;
}

/** What stands for a script that ended in an error. */
const NO_ANSWER = "no answer";

const WINDOW = { label: "main", title: "Sample App (e2e)" };

const plugins = {
  WebDriver: () =>
    Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const { pathname } = new URL(request.url);
        if (pathname === "/status") return Response.json({ value: { ready: true } });
        if (pathname === "/session") {
          return Response.json({ value: { sessionId: "s1", capabilities: { platformName: "macos" } } });
        }
        if (pathname === "/session/s1/screenshot") {
          page.asked.push("screenshot");
          return page.screenshot();
        }
        if (pathname !== "/wdio/eval") return Response.json({ value: null });
        const { script } = (await request.json()) as { script: string };
        // The script as the engine wrote it, inside what the client adds.
        const own = [HIDE_SCRIPT, SHOW_SCRIPT].find((one) => script.includes(one)) ?? script;
        const value = script.includes("get_all_windows") ? [["main"], WINDOW.title] : answer(own);
        return Response.json({ value: value === NO_ANSWER ? { failed: value } : { json: JSON.stringify(value) } });
      },
    }),
  bridge: () =>
    Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request, srv) => (srv.upgrade(request) ? undefined : new Response("", { status: 400 })),
      websocket: {
        async message(ws, raw) {
          const { id, command, args } = JSON.parse(String(raw));
          const reply = (body: object) => ws.send(JSON.stringify({ id, ...body }));
          if (command === "list_windows") return void reply({ success: true, data: [WINDOW] });
          if (command === "execute_js") {
            const own = [HIDE_SCRIPT, SHOW_SCRIPT].find((one) => args.script.includes(one)) ?? args.script;
            const value = answer(own);
            return void reply(
              value === NO_ANSWER
                ? { success: false, error: value }
                : { success: true, data: { json: JSON.stringify(value) } },
            );
          }
          page.asked.push("screenshot");
          expect([command, args]).toEqual(["capture_native_screenshot", { format: "png", windowLabel: "main" }]);
          const taken = await page.screenshot();
          if (!taken.ok) return void reply({ success: false, error: "no picture" });
          const { value } = (await taken.json()) as { value: string };
          reply({ success: true, data: { dataUrl: `data:image/png;base64,${value}`, imageWidth: 960 } });
        },
      },
    }),
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "e2e-tauri-shots-"));
  page = {
    asked: [],
    hidden: 1,
    secure: [1],
    safe: [true],
    screenshot: () => Response.json({ value: PNG.toString("base64") }),
  };
});
afterEach(() => {
  server.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

async function open(plugin: keyof typeof plugins) {
  server = plugins[plugin]();
  const engine = tauri({
    mode: "attach",
    bridgePort: server.port as number,
    expectedTitle: WINDOW.title,
    ready: "true",
    readyTimeoutMs: 3_000,
  });
  await engine.init!({ log: () => {}, projectRoot: dir } as never);
  await engine.startAttempt!({ artifactsDir: dir } as never);
  return engine;
}

const context = (timeoutMs = 3_000, signal = new AbortController().signal) => ({ timeoutMs, signal }) as never;

for (const plugin of ["WebDriver", "bridge"] as const) {
  describe(`a screenshot over ${plugin}`, () => {
    test("is taken while the secret fields are hidden, and kept with the results", async () => {
      const engine = await open(plugin);
      const paths = [
        await engine.artifacts!.screenshot("../../a secret", context()),
        await engine.artifacts!.screenshot(undefined, context()),
      ];
      await engine.dispose!({} as never);
      // The label comes from the test, so it stays out of the path.
      expect(paths).toEqual([join("screenshots", "001.png"), join("screenshots", "002.png")]);
      expect(paths.some(isAbsolute)).toBe(false);
      for (const path of paths) expect(readFileSync(join(dir, path)).equals(PNG)).toBe(true);
      expect(page.asked).toEqual(["hide", "screenshot", "show", "hide", "screenshot", "show"]);
    });

    test("goes with the tree when asked for, and only then", async () => {
      const engine = await open(plugin);
      const without = await engine.observe!(context());
      expect(page.asked).toEqual(["tree"]);
      const seen = await engine.observe!(context(), { pixels: true });
      await engine.dispose!({} as never);
      expect(without.pixels).toBeUndefined();
      expect(seen.root).toEqual(without.root);
      expect(seen.maskedRegionCount).toBe(1);
      expect(seen.pixels).toMatchObject({ mediaType: "image/png", width: 960, height: 1280, scale: 2 });
      expect(Buffer.from(seen.pixels!.data).equals(PNG)).toBe(true);
    });

    test("goes with another tree when a field left after the first was read", async () => {
      page.hidden = 1;
      page.secure = [2, 1];
      const engine = await open(plugin);
      const seen = await engine.observe!(context(), { pixels: true });
      expect(page.asked).toEqual(["tree", "hide", "screenshot", "show", "tree", "hide", "screenshot", "show"]);
      expect(seen.root.children![0]!.children!.length).toBe(1);
      // One that never matches is for the CLI to refuse.
      page.secure = [2];
      page.asked.length = 0;
      expect((await engine.observe!(context(), { pixels: true })).maskedRegionCount).toBe(1);
      expect(page.asked.filter((what) => what === "screenshot").length).toBe(3);
      await engine.dispose!({} as never);
    });

    test("has only the time of the operation", async () => {
      const engine = await open(plugin);
      page.screenshot = () => new Promise(() => {});
      const from = performance.now();
      const error = await engine.artifacts!.screenshot("one", context(400)).catch((err: Error) => err);
      expect(performance.now() - from).toBeLessThan(2_000);
      expect(error).toBeInstanceOf(Error);
      expect(page.asked).toEqual(["hide", "screenshot", "show"]);
      await engine.dispose!({} as never);
    });

    test("stays with the attempt that asked for it", async () => {
      const engine = await open(plugin);
      const slow = Promise.withResolvers<Response>();
      const quick = page.screenshot;
      page.screenshot = () => slow.promise;
      const taken = engine.artifacts!.screenshot("one", context());
      while (page.asked.length < 2) await Bun.sleep(5);
      const later = join(dir, "later");
      await engine.startAttempt!({ artifactsDir: later } as never);
      slow.resolve(quick() as Response);
      expect(existsSync(join(dir, await taken))).toBe(true);
      expect(existsSync(later)).toBe(false);
      await engine.dispose!({} as never);
    });

    test("is taken again when a secret field may have shown", async () => {
      page.safe = [false, NO_ANSWER, true];
      const engine = await open(plugin);
      await engine.artifacts!.screenshot("one", context());
      await engine.dispose!({} as never);
      expect(page.asked).toEqual(Array(3).fill(["hide", "screenshot", "show"]).flat());
    });

    test("is not kept when it never was safe", async () => {
      page.safe = [false];
      const engine = await open(plugin);
      const error = await engine.artifacts!.screenshot("one", context()).catch((err: Error) => err);
      const seen = await engine.observe!(context(), { pixels: true });
      await engine.dispose!({} as never);
      expect(String(error)).toContain("password fields");
      expect(existsSync(join(dir, "screenshots"))).toBe(false);
      expect(seen.pixels).toBeUndefined();
      expect(seen.maskedRegionCount).toBe(1); // The CLI reads it as withheld.
    });

    test("waits for the one before, and for all before one that gave up", async () => {
      const engine = await open(plugin);
      const slow = Promise.withResolvers<Response>();
      const quick = page.screenshot;
      page.screenshot = () => slow.promise;
      const stop = new AbortController();
      const first = engine.artifacts!.screenshot("first", context());
      const second = Promise.resolve(engine.artifacts!.screenshot("second", context(3_000, stop.signal)));
      const gaveUp = second.catch((err: Error) => err);
      const third = engine.observe!(context(), { pixels: true });
      while (!page.asked.includes("screenshot")) await Bun.sleep(5);
      stop.abort();
      expect(await gaveUp).toMatchObject({ code: "CANCELLED" });
      await Bun.sleep(50);
      const pictures = () => page.asked.filter((what) => what !== "tree");
      expect(pictures()).toEqual(["hide", "screenshot"]);
      page.screenshot = quick;
      slow.resolve(quick() as Response);
      await Promise.all([first, third]);
      await engine.dispose!({} as never);
      expect(pictures()).toEqual(["hide", "screenshot", "show", "hide", "screenshot", "show"]);
    });

    test("that fails or is cancelled shows the fields again", async () => {
      const engine = await open(plugin);
      page.screenshot = () => Response.json({ value: { error: "unknown error", message: "no picture" } }, { status: 500 });
      const failed = await engine.artifacts!.screenshot("one", context()).catch((err: Error) => err);
      expect(String(failed)).toContain("no picture");
      expect(page.asked).toEqual(["hide", "screenshot", "show"]);

      page.asked.length = 0;
      page.screenshot = () => new Promise(() => {});
      const stop = new AbortController();
      const cancelled = Promise.resolve(engine.artifacts!.screenshot("two", context(3_000, stop.signal))).catch((err: Error) => err);
      while (page.asked.length < 2) await Bun.sleep(5);
      stop.abort();
      expect(await cancelled).toMatchObject({ code: "CANCELLED" });
      expect(page.asked).toEqual(["hide", "screenshot", "show"]);
      await engine.dispose!({} as never);
    });
  });
}

test("a password field behind a dialog is hidden and counted, though the tree leaves it out", async () => {
  const env = installFakeDom();
  try {
    const field = env.document.body.append(new FakeEl("input", env.log, { attrs: { type: "password" } }));
    env.document.body.append(Object.assign(new FakeEl("dialog", env.log), { modal: true }));
    const shown: string[] = [];
    // What the picture would show of it, asked as the page is about to be shown again.
    server = serveFakePage((script) => {
      if (script.includes(SHOW_SCRIPT)) shown.push(field.style.getPropertyValue("opacity"));
      return undefined;
    });
    const engine = tauri({
      mode: "attach",
      bridgePort: server.port as number,
      expectedTitle: WINDOW.title,
      ready: "true",
    });
    await engine.init!({ log: () => {}, projectRoot: dir } as never);
    const seen = await engine.observe!(context(), { pixels: true });
    await engine.dispose!({} as never);
    expect(JSON.stringify(seen.root)).toContain('"dialog"');
    expect(JSON.stringify(seen.root)).not.toContain('"secure"');
    expect(seen.maskedRegionCount).toBe(1);
    expect(shown).toEqual(["0"]);
    expect(seen.pixels).toBeDefined();
    expect(field.style.getPropertyValue("opacity")).toBe("");
  } finally {
    env.restore();
  }
});
