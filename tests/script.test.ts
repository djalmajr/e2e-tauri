import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { BridgeError, BridgeTimeoutError, TauriBridgeClient } from "../src/bridge.ts";
import { tauri, type TauriAfterReadyContext, type TauriFixture } from "../src/index.ts";
import { expressionError, startScript, syntaxError } from "../src/script.ts";
import { WebDriverClient } from "../src/webdriver.ts";

/** What both clients owe a script, against fakes of the two plugins whose page runs it. */

const WINDOW = { label: "main", title: "Sample App (e2e)" };
const servers: Array<{ stop(force: boolean): unknown }> = [];
afterAll(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

/** Runs the text of a request as the body of a function of the page. */
type Run = (body: string, ...args: unknown[]) => unknown;

function newPage(load: () => void = () => {}) {
  const window: Record<string, any> = {
    __TAURI_INTERNALS__: {
      invoke: async (command: string) => command === "wait" ? Bun.sleep(5_000) :
        command.endsWith("get_all_windows") ? ["main"] : command.endsWith("title") ? WINDOW.title : `did ${command}`,
    },
  };
  const location = { href: "app://localhost/", protocol: "app:", host: "localhost", reload: load };
  const performance = { getEntriesByType: () => [] };
  const history = { replaceState: () => {} };
  const run: Run = (body, ...args) =>
    new Function("window", "location", "performance", "history", "Map", `return (function () { ${body} }).apply(null, arguments[5]);`)(
      window, location, performance, history, window.Map ?? Map, args,
    );
  return { window, run };
}

/** `instead` answers a request by its number, from 1: `"silence"`, or a value. */
function startPlugin(plugin: "WebDriver" | "bridge", instead: (request: number, text: string) => unknown = () => undefined) {
  const app = { page: newPage(), requests: 0, longest: 0 };
  const load = () => void (app.page = newPage(load));
  load();
  const answer = async (text: string, own: () => unknown): Promise<unknown> => {
    const from = performance.now();
    const other = instead(++app.requests, text);
    if (other === "silence") return new Promise(() => {});
    const value = await (other === undefined ? own() : other);
    app.longest = Math.max(app.longest, performance.now() - from);
    return value;
  };
  if (plugin === "WebDriver") {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const { pathname } = new URL(request.url);
        if (pathname === "/status") return Response.json({ value: { ready: true } });
        if (pathname === "/session") return Response.json({ value: { sessionId: "s1" } });
        if (pathname !== "/wdio/eval") return Response.json({ value: null });
        const { script } = (await request.json()) as { script: string };
        const own = () =>
          new Promise((done) => app.page.run(script, ({ value }: { value: unknown }) => done(value)));
        return Response.json({ value: await answer(script, own) });
      },
    });
    servers.push(server);
    return { app, port: server.port as number };
  }
  // The plugin runs one script at a time, and leaves one without an answer.
  let last: Promise<unknown> = Promise.resolve();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request, srv) => (srv.upgrade(request) ? undefined : new Response("", { status: 400 })),
    websocket: {
      message(ws, raw) {
        const { id, command, args } = JSON.parse(String(raw));
        const reply = (data: unknown) => ws.send(JSON.stringify({ id, success: true, data }));
        if (command === "list_windows") return void reply([WINDOW]);
        const { script } = args as { script: string };
        // It puts `return` only before a script that is one call.
        const body = script.endsWith(")()") ? `return ${script}` : script;
        const before = last;
        last = (async () => {
          await before;
          const done = answer(script, async () => app.page.run(body) ?? null).then(reply, (err: Error) =>
            reply({ __mcp_error__: err.message }),
          );
          await Promise.race([done, Bun.sleep(5_000)]);
        })();
      },
    },
  });
  servers.push(server);
  return { app, port: server.port as number };
}

const refusal = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error("it did not reject");
    },
    (err: Error) => err,
  );

const timed = async <T>(work: Promise<T>) => {
  const from = performance.now();
  const value = await work;
  return { value, ms: performance.now() - from };
};

const later = (ms: number, end = "done('over')") =>
  `new Promise((done, fail) => { window.runs = (window.runs || 0) + 1; setTimeout(() => ${end}, ${ms}); })`;
const NEVER = "new Promise(() => {})";

const engineOn = (port: number, extra: object = {}) =>
  tauri({ mode: "attach", bridgePort: port, expectedTitle: WINDOW.title, ready: "true", readyTimeoutMs: 9_000, ...extra });
const info = { signal: new AbortController().signal, log: () => {}, projectRoot: "." } as never;

type Engine = ReturnType<typeof engineOn>;
/** The `tauri` fixture, with the time that the CLI gives at each call. */
const fixtureOf = (engine: Engine, operation: () => { timeoutMs: number; signal: AbortSignal }) =>
  (engine as any).fixtures.tauri({ operation, fixture: (_: string, surface: object) => surface }) as TauriFixture;

for (const plugin of ["WebDriver", "bridge"] as const) {
  const open = async (instead?: Parameters<typeof startPlugin>[1]) => {
    const { app, port } = startPlugin(plugin, instead);
    const client = await (plugin === "bridge" ? TauriBridgeClient : WebDriverClient).connect("127.0.0.1", port, 2_000);
    return { app, port, client };
  };

  describe(`a script over ${plugin}`, () => {
    // These take seconds each, so they run together.
    const slow: Record<string, () => Promise<void>> = {
      "that waits longer than 4.5 s gives its value, runs once and holds nothing": async () => {
        const { app, client } = await open();
        const waiting = timed(client.evalJs(later(5_200), 20_000));
        await Bun.sleep(200);
        const other = await timed(client.invoke("list_notes"));
        expect(other.value).toBe("did list_notes");
        expect(other.ms).toBeLessThan(1_500);
        const { value, ms } = await waiting;
        expect(value).toBe("over");
        expect(ms).toBeLessThan(6_500);
        expect(app.page.window.runs).toBe(1);
        expect(app.longest).toBeLessThan(2_000);
      },
      "that fails after 5 s says its error": async () => {
        const { client } = await open();
        const error = await refusal(client.evalJs(later(5_000, "fail(new Error('too bad'))"), 20_000));
        expect(error.message).toBe("script failed: too bad");
        expect(error).not.toBeInstanceOf(BridgeTimeoutError);
      },
      "is asked again when a busy page gives no answer about it": async () => {
        const { app, client } = await open((request) => (request === 2 ? "silence" : undefined));
        expect(await client.evalJs(later(300), 20_000)).toBe("over");
        expect(app.requests).toBe(3);
        expect(app.page.window.runs).toBe(1);
      },
      "whose start gives no answer is a timeout after 4.5 s, and is not sent again": async () => {
        const { app, client } = await open(() => "silence");
        const { value, ms } = await timed(refusal(client.evalJs("1", 8_000)));
        expect(value).toBeInstanceOf(BridgeTimeoutError);
        expect(ms).toBeGreaterThan(4_300);
        expect(ms).toBeLessThan(6_000);
        expect(app.requests).toBe(1);
      },
      "of afterReady has what is left of readyTimeoutMs": async () => {
        const seen: unknown[] = [];
        const engine = engineOn(startPlugin(plugin).port, {
          afterReady: async ({ evalJs, invoke }: TauriAfterReadyContext) => void seen.push(...(await Promise.all([evalJs(later(5_000)), invoke("wait")]))),
        });
        await engine.init!(info);
        expect(seen).toEqual(["over", null]);
        await engine.dispose!({} as never);
      },
      "of an action has the whole time of the action": async () => {
        let until = Infinity;
        const { port } = startPlugin(plugin, (_, text) => {
          if (text.includes('"refId":"n1"')) {
            until = performance.now() + 5_000;
            return { pending: true };
          }
          if (until === Infinity) return undefined;
          return performance.now() > until
            ? { json: '{"ok":true}' }
            : Bun.sleep(500).then(() => ({ pending: true }));
        });
        const engine = engineOn(port);
        await engine.init!(info);
        const context = { timeoutMs: 15_000, signal: new AbortController().signal } as never;
        await engine.perform!({ id: "n1", revision: "" }, { kind: "hover" }, context);
        expect(performance.now()).toBeGreaterThan(until);
        await engine.dispose!({} as never);
      },
      "of an action without a time of its own is a timeout after 4.5 s, also after a scroll": async () => {
        let acts = 0;
        const { port } = startPlugin(plugin, (_, text) => {
          if (text.includes('"refId":"n1"')) {
            return ++acts === 1 ? { json: '{"ok":true,"scrolled":true}' } : { pending: true };
          }
          if (acts === 0) return undefined;
          return acts === 1 ? { json: "true" } : Bun.sleep(200).then(() => ({ pending: true }));
        });
        const engine = engineOn(port);
        await engine.init!(info);
        const { value, ms } = await timed(
          refusal(Promise.resolve(engine.perform!({ id: "n1", revision: "" }, { kind: "hover" }, {} as never))),
        );
        expect(value).toMatchObject({ code: "ACTION_MAY_HAVE_COMMITTED" });
        expect(ms).toBeGreaterThan(4_300);
        expect(ms).toBeLessThan(7_000);
        await engine.dispose!({} as never);
      },
    };
    const names = Object.keys(slow);
    let results: Array<Promise<unknown>> | undefined;
    names.forEach((name, index) =>
      test(name, async () => {
        results ??= names.map((one) => slow[one]!().then(() => undefined, (err: unknown) => ({ err })));
        const failed = (await results[index]) as { err: unknown } | undefined;
        if (failed) throw failed.err;
      }, 20_000),
    );

    test("that never ends is a timeout at its limit, and nothing asks for it after", async () => {
      const { app, client } = await open();
      const { value, ms } = await timed(refusal(client.evalJs(NEVER, 1_300)));
      expect(value).toBeInstanceOf(BridgeTimeoutError);
      expect(value.message).toBe("the script started, and gave no answer within 1300ms");
      expect(ms).toBeGreaterThan(1_200);
      expect(ms).toBeLessThan(1_900);
      const { requests } = app;
      await Bun.sleep(1_300);
      expect(app.requests).toBe(requests);
    });

    test("is not asked for once its signal aborts, nor sent after", async () => {
      const { app, client } = await open();
      const run = new AbortController();
      const waiting = refusal(client.evalJs(NEVER, 20_000, run.signal));
      await Bun.sleep(100);
      const reason = new Error("the test ended");
      run.abort(reason);
      expect(await waiting).toBe(reason);
      expect(app.requests).toBe(2);
      expect(await refusal(client.invoke("save", {}, 20_000, run.signal))).toBe(reason);
      expect(app.requests).toBe(2);
    });

    test("whose page goes away while it waits may have happened, and says so at once", async () => {
      const { app, client } = await open();
      const waiting = timed(refusal(client.evalJs(later(60_000), 20_000)));
      await Bun.sleep(100);
      const old = app.page;
      app.page = newPage();
      const { value, ms } = await waiting;
      expect(value).toBeInstanceOf(BridgeTimeoutError);
      expect(value.message).toBe("the script started, and gave no answer: another page loaded");
      expect(ms).toBeLessThan(2_000);
      expect([old.window.runs, app.page.window.runs]).toEqual([1, undefined]);
    });

    test("does not wait for the many that wait", async () => {
      const { client } = await open();
      const run = new AbortController();
      const many = Array.from({ length: 6 }, () => refusal(client.evalJs(NEVER, 20_000, run.signal)));
      await Bun.sleep(1_100);
      const { value, ms } = await timed(client.evalJs("1 + 1"));
      expect(value).toBe(2);
      expect(ms).toBeLessThan(1_800);
      run.abort();
      await Promise.all(many);
    });

    test("gives what it says, whatever it is", async () => {
      const { client } = await open();
      for (const [script, value] of [
        ["1 + 1; ", 2],
        ["\n({ a: [1, null] }) // why", { a: [1, null] }],
        ["undefined", null],
        ["Promise.resolve()", null],
        ["const n = 1; n", null],
        ["const n = 1; return n;", 1],
        ["const n = await 2; return n;", 2],
      ] as const) {
        expect([script, await client.evalJs(script)]).toEqual([script, value]);
      }
    });

    test("gives bytes and maps as the commands of Tauri do, at any depth", async () => {
      const { app, client } = await open();
      const bytes = "new Uint8Array([104, 105])";
      const named = (name: string) => `({ it: { a: 1, [Symbol.toStringTag]: "${name}" } })`;
      for (const [script, value] of [
        [`new Map([["a", new Map([["b", ${bytes}]])]])`, { a: { b: [104, 105] } }],
        [bytes, [104, 105]],
        [`${bytes}.buffer`, [104, 105]],
        [`({ list: [${bytes}, { buffer: ${bytes}.buffer }] })`, { list: [[104, 105], { buffer: [104, 105] }] }],
        // What the serializer of Tauri leaves to JSON.
        ["[new Set([1]), new Uint16Array([7]), new Date(0), NaN]", [{}, { 0: 7 }, "1970-01-01T00:00:00.000Z", null]],
        [`Object.assign(${bytes}, { toJSON: () => "mine" })`, "mine"],
        // An object of the app with one of these names is not one.
        ...["Map", "Uint8Array", "ArrayBuffer"].map((name) => [named(name), { it: { a: 1 } }] as const),
        // What gives an error when it is read.
        ["[new Proxy(new Map([[1, 2]]), {}), 7]", [{}, 7]],
        [`(() => { const { buffer } = ${bytes}; structuredClone(buffer, { transfer: [buffer] }); return { buffer }; })()`, { buffer: {} }],
      ] as const) {
        expect([script, await client.evalJs(script)]).toEqual([script, value]);
        expect([script, await client.evalJs(`Promise.resolve(${script})`)]).toEqual([script, value]);
      }
      // A page can use the name of the class for something else.
      for (const other of [class { zoom = 3; }, () => 1, {}]) {
        delete app.page.window.__e2eTauriRuns;
        app.page.window.Map = other;
        expect(await client.evalJs("({ a: 1 })")).toEqual({ a: 1 });
        expect(await client.evalJs("Promise.resolve({ a: 1 })")).toEqual({ a: 1 });
      }
    });

    test("that ends in something that cannot be sent, or is no Error, says what", async () => {
      const { client } = await open();
      const messages = async (thrown: string) =>
        (await Promise.all([
          refusal(client.evalJs(`(() => { throw ${thrown}; })()`)),
          refusal(client.evalJs(`Promise.reject(${thrown})`)),
        ])).map(({ message }) => message);
      for (const [thrown, text] of [
        ["'no'", "no"],
        ["null", "null"],
        ["undefined", "undefined"],
        ["({ code: 5 })", '{"code":5}'],
        ["(() => { const it = Object.create(null); it.it = it; return it; })()", "an error that has no text"],
      ] as const) {
        expect(await messages(thrown)).toEqual(Array(2).fill(`script failed: ${text}`));
      }
      for (const script of ["1n", "Promise.resolve(1n)"]) {
        const error = await refusal(client.evalJs(script));
        expect(error.message).toMatch(/^script failed: .*BigInt/);
        expect(error).not.toBeInstanceOf(BridgeTimeoutError);
      }
    });

    test("with a syntax error is not sent, and says the line", async () => {
      const { app, client } = await open();
      const { value, ms } = await timed(refusal(client.evalJs("\nconst n = 1;\n  n +* 2;\nreturn n;", 20_000)));
      expect(value).toBeInstanceOf(BridgeError);
      expect(value).not.toBeInstanceOf(BridgeTimeoutError);
      expect(value.message).toMatch(/^syntax error in line 3 of the script: .*'?\*'?.*\n  n \+\* 2;$/);
      expect(ms).toBeLessThan(500);
      expect(app.requests).toBe(0);
    });
  });

  describe(`the engine over ${plugin}`, () => {
    test("gives a script of the test the time and the signal of each call", async () => {
      const { app, port } = startPlugin(plugin);
      const engine = engineOn(port);
      await engine.init!(info);
      const run = new AbortController();
      let timeoutMs = 300;
      const fixture = fixtureOf(engine, () => ({ timeoutMs, signal: run.signal }));
      for (const call of [() => fixture.evalJs(NEVER), () => fixture.invoke("wait")]) {
        expect((await refusal(call())).message).toContain(`no answer within ${timeoutMs}ms`);
        timeoutMs = 500;
      }
      timeoutMs = 0; // No time given: that of the CLI.
      expect(await fixture.evalJs(later(100))).toBe("over");
      expect(await fixture.invoke("save")).toBe("did save");
      const waiting = timed(refusal(fixture.evalJs(NEVER)));
      setTimeout(() => run.abort(), 100);
      const { value, ms } = await waiting;
      expect(value).toMatchObject({ code: "CANCELLED" });
      expect(ms).toBeLessThan(500);
      const { requests } = app;
      expect(await refusal(fixture.invoke("save"))).toMatchObject({ code: "CANCELLED" });
      await Bun.sleep(1_000);
      expect(app.requests).toBe(requests);
      await engine.dispose!({} as never);
    });

    test("ends a resize with the test, and with the time it has", async () => {
      const engine = engineOn(startPlugin(plugin).port);
      await engine.init!(info);
      let run = new AbortController();
      const { resize } = fixtureOf(engine, () => ({ timeoutMs: 300, signal: run.signal }));
      const client = plugin === "bridge" ? TauriBridgeClient : WebDriverClient;
      const asked = spyOn(client.prototype, "resize").mockImplementation(() => new Promise<never>(() => {}));
      const waiting = timed(refusal(resize(620, 540)));
      setTimeout(() => run.abort(), 100);
      const { value, ms } = await waiting;
      expect(value).toMatchObject({ code: "CANCELLED" });
      expect(ms).toBeLessThan(250);
      const handed = () => (asked.mock.lastCall as unknown as [number, number, AbortSignal])[2];
      expect(asked.mock.lastCall!.slice(0, 2)).toEqual([620, 540]);
      expect(handed().aborted).toBe(true);

      run = new AbortController();
      void resize(480, 640);
      expect(handed().aborted).toBe(false);
      await Bun.sleep(400); // The CLI gave 300 ms, and says so by itself.
      expect(handed().aborted).toBe(true);
      expect(run.signal.aborted).toBe(false);
      asked.mockRestore();
      await engine.dispose!({} as never);
    });

    /** Cancels what `start` begins, once `reached`, and sees that nothing more is sent. */
    const cancelled = async (
      app: { requests: number },
      start: (context: never) => unknown,
      reached: () => boolean,
    ) => {
      const run = new AbortController();
      const ended = refusal(Promise.resolve(start({ timeoutMs: 20_000, signal: run.signal } as never)));
      while (!reached()) await Bun.sleep(5);
      await Bun.sleep(100);
      run.abort();
      expect(await ended).toMatchObject({ code: "CANCELLED" });
      const { requests } = app;
      await Bun.sleep(1_200);
      expect(app.requests).toBe(requests);
    };

    test("stops asking for an action that is cancelled", async () => {
      let started = false;
      const { app, port } = startPlugin(plugin, (_, text) => {
        started ||= text.includes('"refId":"n1"');
        return started ? Bun.sleep(100).then(() => ({ pending: true })) : undefined;
      });
      const engine = engineOn(port);
      await engine.init!(info);
      const hover = (context: never) => engine.perform!({ id: "n1", revision: "" }, { kind: "hover" }, context);
      await cancelled(app, hover, () => started);
      await engine.dispose!({} as never);
    });

    test("says that an action may have happened, when it gives no answer and is cancelled", async () => {
      const { port } = startPlugin(plugin, (_, text) => (text.includes('"refId":"n1"') ? "silence" : undefined));
      const engine = engineOn(port);
      await engine.init!(info);
      const run = new AbortController();
      setTimeout(() => run.abort(), 100);
      const context = { timeoutMs: 600, signal: run.signal } as never;
      const hover = engine.perform!({ id: "n1", revision: "" }, { kind: "hover" }, context);
      expect(await refusal(Promise.resolve(hover))).toMatchObject({ code: "ACTION_MAY_HAVE_COMMITTED" });
      await engine.dispose!({} as never);
    });

    test("stops asking for ready when its restart is cancelled", async () => {
      const { app, port } = startPlugin(plugin);
      app.page.window.first = true;
      const engine = engineOn(port, { ready: `window.first || ((window.asked = true), await ${NEVER})` });
      await engine.init!(info);
      await cancelled(app, (context) => engine.session!.restart!(context), () => app.page.window.asked);
      await engine.dispose!({} as never);
    });

    test("stops asking for a script of afterReady when the hook is over", async () => {
      const { app, port } = startPlugin(plugin);
      let waits = false;
      let asked = false;
      const engine = engineOn(port, {
        afterReady: async ({ evalJs }: TauriAfterReadyContext) => {
          if (!waits) return;
          asked = true;
          await evalJs(NEVER);
        },
      });
      await engine.init!(info);
      waits = true;
      await cancelled(app, (context) => engine.session!.restart!(context), () => asked);
      await engine.dispose!({} as never);
    });

    // With less than 2 s in all, every question is cut short by the end.
    const noAnswer = /\((bridge timeout after \d+ms|no answer to \/wdio\/eval within \d+ms)/;
    for (const [what, ready, readyTimeoutMs, from, instead, reason] of [
      ["its last answer, when it is silent after it", "window.isUp", 1_900, 2, "silence", /\(ready expression returned false\)$/],
      ["the silence, when it had time to answer", "window.isUp", 5_000, 2, "silence", noAnswer],
      ["the silence, when it never answered", "window.isUp", 1_900, 1, "silence", noAnswer],
      ["that another loaded, however late", "window.isUp", 1_900, 2, { pending: true }, /: another page loaded\)$/],
      ["its last error, however late", "window.isUp = window.isUp === undefined ? false : nowhere.isUp", 1_900, 1, undefined, /\(script failed: .*nowhere/],
    ] as const) {
      test(`says of a page that never is ready ${what}`, async () => {
        let asked = 0;
        const { port } = startPlugin(plugin, (_request, text) =>
          text.includes("isUp") && ++asked >= from ? instead : undefined,
        );
        const engine = engineOn(port, { ready, readyTimeoutMs });
        expect((await refusal(Promise.resolve(engine.init!(info)))).message).toMatch(reason);
      });
    }

    test("says of the page after a restart its last answer, when it is silent after it", async () => {
      let asked = 0;
      const { app, port } = startPlugin(plugin, (_request, text) =>
        text.includes("mark: window.") && ++asked > 1 ? "silence" : undefined,
      );
      app.page.window.isUp = true;
      const engine = engineOn(port, { ready: "window.isUp", readyTimeoutMs: 4_000 });
      await engine.init!(info);
      const restart = engine.session!.restart!({ timeoutMs: 1_900 } as never);
      expect((await refusal(Promise.resolve(restart))).message).toMatch(/\(ready=false mark=null\)$/);
    });

    test("does not take a promise for ready, in the first page or in the next", async () => {
      const { app, port } = startPlugin(plugin);
      const never = engineOn(port, { ready: "Promise.resolve(false)", readyTimeoutMs: 600 });
      expect((await refusal(Promise.resolve(never.init!(info)))).message).toContain(
        "ready expression never became true within 600ms (ready expression returned a promise)",
      );
      app.page.window.first = true;
      const engine = engineOn(port, { ready: "window.first || Promise.resolve(true)", readyTimeoutMs: 4_000 });
      await engine.init!(info);
      const restart = engine.session!.restart!({ timeoutMs: 1_500 } as never);
      expect((await refusal(Promise.resolve(restart))).message).toContain("(ready=a promise mark=");
      await engine.dispose!({} as never);
    });

    test("takes only the text of a script, in a test and in afterReady", async () => {
      const { port } = startPlugin(plugin);
      const engine = engineOn(port);
      await engine.init!(info);
      const { evalJs } = fixtureOf(engine, () => ({ timeoutMs: 4_000, signal: new AbortController().signal }));
      for (const [value, type] of [[() => 1, "function"], [undefined, "undefined"], [{ a: 1 }, "object"]]) {
        expect((await refusal(evalJs(value as never))).message).toBe(
          `evalJs takes the text of a script, got a value of type ${type}`,
        );
      }
      await engine.dispose!({} as never);
      const hook = engineOn(port, {
        afterReady: async (page: TauriAfterReadyContext) => void (await page.evalJs((() => 1) as never)),
      });
      expect((await refusal(Promise.resolve(hook.init!(info)))).message).toBe(
        "tauri engine: afterReady failed: evalJs takes the text of a script, got a value of type function",
      );
    });

    test("fails at once for a syntax error in afterReady", async () => {
      const { port } = startPlugin(plugin);
      const hook = engineOn(port, {
        afterReady: async ({ evalJs }: TauriAfterReadyContext) => void (await evalJs("1 +* 2")),
      });
      const { value, ms } = await timed(refusal(Promise.resolve(hook.init!(info))));
      expect(value.message).toMatch(/afterReady failed: syntax error in line 1 of the script: .*\n  1 \+\* 2$/);
      expect(ms).toBeLessThan(1_500);
    });
  });
}

describe("over the bridge on macOS", () => {
  /** What makes the plugin take the answer by a command of the page: `should_use_native_evaluation`. */
  const BY_COMMAND = ["await ", "async ", "(async", ".then(", "Promise.", "new Promise("];

  test("a start has none of the texts that send its answer by a command", () => {
    for (const script of ["1 + 1", "const n = 1; return n;", "location.href"]) {
      const start = startScript(script, "one");
      expect(BY_COMMAND.filter((text) => start.includes(text))).toEqual([]);
    }
  });

  test("a script of its own that waits still goes by a command", () => {
    expect(startScript("await up", "one")).toContain("async ");
  });

  /** A page that a command of Tauri is refused to, once it is of another site. */
  test("restart and reset come back from a page of another site", async () => {
    const APP = "tauri://localhost/";
    const OTHER = "https://login.example/";
    let href = APP;
    let window: Record<string, unknown> = {};
    const load = (to: string) => {
      href = to;
      window = {};
    };
    const location = {
      get href() { return href; },
      get protocol() { return new URL(href).protocol; },
      get host() { return new URL(href).host; },
      reload: () => void setTimeout(load, 20, href),
      replace: (to: string) => void setTimeout(load, 20, to),
    };
    const history = {
      replaceState: (_: unknown, __: unknown, to: string) => {
        if (new URL(to).host !== location.host) throw new Error("SecurityError");
        href = to;
      },
    };
    const performance = { getEntriesByType: () => [{ name: href }] };
    const storage = { clear() {} };
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request, srv) => (srv.upgrade(request) ? undefined : new Response("", { status: 400 })),
      websocket: {
        async message(ws, raw) {
          const { id, command, args } = JSON.parse(String(raw));
          const reply = (data: unknown) => ws.send(JSON.stringify({ id, success: true, data }));
          if (command === "list_windows") return void reply([WINDOW]);
          const { script } = args as { script: string };
          const from = href;
          const value = await new Function(
            "window", "location", "history", "performance", "localStorage", "sessionStorage", "addEventListener",
            `return ${script}`,
          )(window, location, history, performance, storage, storage, () => {});
          const byCommand = BY_COMMAND.some((text) => script.includes(text));
          if (!byCommand || from.startsWith("tauri:")) reply(value);
        },
      },
    });
    servers.push(server);
    const engine = engineOn(server.port as number, { readyTimeoutMs: 3_000 });
    await engine.init!(info);
    for (const kind of ["restart", "reset"] as const) {
      load(OTHER);
      await engine.session![kind]!({ timeoutMs: 8_000, signal: new AbortController().signal } as never);
      expect(href).toBe(APP);
    }
    await engine.dispose!({} as never);
  });
});

describe("a script with a comment after its last semicolon", () => {
  const valueOf = (script: string) => {
    const outcome = new Function("window", `return ${startScript(script, "s1")}`)({}) as { json: string };
    return JSON.parse(outcome.json);
  };

  test.each([
    ["1; // the value", 1],
    ['({ a: "x; // y" }).a; // the value', "x; // y"],
    ['{ "a": 1 }; /* the; value */', { a: 1 }],
    ["[1, 2] // one; two\n  .length; // three", 2],
  ])("%s is still one expression", (script, value) => {
    expect(syntaxError(script)).toBeUndefined();
    expect(valueOf(script)).toEqual(value);
  });

  test.each(['const a = 1; a; // the value', '1; "// not a comment"', "if (true) { 1; } // the value"])("%s is not", (script) => {
    expect(valueOf(script)).toBeNull();
  });

  test.each(["go() // why; /*\nstop() // */", "go() // first; /* then\nstop() /* x */", "go() //; /*\nstop() //; */"])(
    "%j runs whole, with a semicolon and what looks like a comment inside its comment",
    (script) => {
      const calls: string[] = [];
      new Function("window", "go", "stop", startScript(script, "s1"))({}, () => calls.push("go"), () => calls.push("stop"));
      expect(calls).toEqual(["go", "stop"]);
    },
  );

  test("many lines that are commented out take no time", () => {
    const from = performance.now();
    expect(valueOf(`const a = 1;\n${"// a + 1;\n".repeat(20_000)}`)).toBeNull();
    expect(performance.now() - from).toBeLessThan(1_000);
  });

  test("a line of slashes takes no time", () => {
    const from = performance.now();
    expect(valueOf(`const a = 1;\n${"/".repeat(80)}\n${"/* a */ ".repeat(80)}\nreturn a`)).toBe(1);
    expect(performance.now() - from).toBeLessThan(1_000);
  });
});

describe("the place of a syntax error", () => {
  for (const [name, script, line, text] of [
    ["in statements", "let a;\nlet a;", 2, "let a;"],
    ["after blank lines", "\n\n  1 +* 2", 3, "1 +* 2"],
    ["at the end, where something is missing", "const a = 1;\nsave(a\n\n", 2, "save(a"],
    ["in an object, which is no block", "\n{\n  a: 1,\n  b: 2,\n  c: 3,,\n}", 5, "c: 3,,"],
    ["in one that waits", "await 1;\nawait +;", 2, "await +;"],
    ["in one that closes what the client opened", "1;\n}; save(); {", 2, "}; save(); {"],
  ] as const) {
    test(name, () => {
      const [first, second] = syntaxError(script)!.split("\n");
      expect(first).toStartWith(`syntax error in line ${line} of the script: `);
      expect(second).toBe(`  ${text}`);
    });
  }

  for (const [name, end] of [["CRLF", "\r\n"], ["LF", "\n"], ["CR", "\r"], ["U+2028", "\u2028"], ["U+2029", "\u2029"]] as const) {
    test(`counts ${name} as the parser does`, () => {
      const [first, second] = syntaxError(["let a;", "a = 1;", "a +* 2;", "return a;"].join(end))!.split("\n");
      expect(first).toStartWith("syntax error in line 3 of the script: ");
      expect(second).toBe("  a +* 2;");
    });
  }

  test("counts the end of a line that is inside a text", () => {
    expect(syntaxError("const t = 'a\u2028b';\nt +* 2;\nreturn t;")).toMatch(/line 3 of [^\n]*\n  t \+\* 2;$/);
  });

  test("is none in a script that is right", () => {
    for (const script of ["", "1;", "{ a: 1 }", "{ a: 1, b: 2 }", "return 1", "// why", "await 1", "let a; // b"]) {
      expect(syntaxError(script)).toBeUndefined();
    }
    for (const ready of ["true, false", "true // up", "await up"]) expect(expressionError(ready)).toBeUndefined();
    expect(expressionError("const up = 1; up")).toContain("line 1");
  });
});
