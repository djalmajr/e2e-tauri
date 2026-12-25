import { afterEach, describe, expect, test } from "bun:test";
import { BridgeError, BridgeTimeoutError, TauriBridgeClient } from "../src/bridge.ts";
import { connectPage } from "../src/connect.ts";
import { tauri } from "../src/index.ts";
import { asyncBody, pageScript, WebDriverClient } from "../src/webdriver.ts";

/** Runs what the client sends in a page with a `window` of its own. */
const page = (window: Record<string, unknown> = {}) => {
  const ask = (text: string) =>
    new Promise((done) =>
      new Function("window", "done", `(function () { ${text} }).apply(null, [done]);`)(window, done),
    );
  return { window, ask };
};

/** What Tauri answers to the page of the window "main", with two windows open. */
const TAURI: Record<string, unknown> = {
  "plugin:window|get_all_windows": ["main", "second"],
  "plugin:window|title": "Sample App (e2e)",
  "plugin:window|inner_size": { width: 960, height: 1280 },
  "plugin:window|scale_factor": 2,
};

interface Asked {
  readonly what: string;
  readonly body?: any;
}

const servers: Array<{ stop(force: boolean): unknown }> = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

type Answer = Response | undefined | Promise<Response | undefined>;

/**
 * Fake tauri-plugin-wdio-webdriver 2.0.0: what the engine uses of it, in the
 * shapes of the real one, with a page that runs the scripts. `instead` answers
 * a request in another way.
 */
function startServer(instead: (what: string, body: any) => Answer = () => undefined) {
  const asked: Asked[] = [];
  const invoked: Array<[string, unknown]> = [];
  const { window, ask } = page({
    __TAURI_INTERNALS__: {
      invoke: async (command: string, args: unknown) => {
        invoked.push([command, args]);
        if (command in TAURI) return TAURI[command];
        throw `${command} not allowed`;
      },
    },
  });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const what = `${request.method} ${new URL(request.url).pathname}`;
      const body = request.method === "POST" ? await request.json() : undefined;
      asked.push({ what, body });
      const other = await instead(what, body);
      if (other !== undefined) return other;
      switch (what) {
        case "GET /status":
          return Response.json({ value: { ready: true, message: "ready" } });
        case "POST /session":
          return Response.json({ value: { sessionId: "s1", capabilities: {} } });
        case "GET /session/s1/window/rect":
          return Response.json({ value: { x: 0, y: 0, width: 490, height: 670 } });
        case "POST /session/s1/window/rect":
        case "DELETE /session/s1":
          return Response.json({ value: null });
        case "POST /wdio/eval":
          return Response.json({ value: ((await ask(body.script)) as { value: unknown }).value });
        default:
          return new Response("nope", { status: 404 });
      }
    },
  });
  servers.push(server);
  return { port: server.port as number, asked, invoked, window };
}

const connect = (port: number, label?: string) =>
  WebDriverClient.connect("127.0.0.1", port, 2_000, label);

const refusal = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error("it did not reject");
    },
    (err: Error) => err,
  );

describe("a script sent to the page", () => {
  test("gives the value of an expression, a promise's too, and none of statements", async () => {
    const client = await connect(startServer().port);
    expect(await client.evalJs("1 + 1; ")).toBe(2);
    expect(await client.evalJs("({ a: [1, null] }) // why")).toEqual({ a: [1, null] });
    expect(await client.evalJs("Promise.resolve('later')")).toBe("later");
    expect(await client.evalJs("const n = 1; n")).toBeNull();
    expect(await client.evalJs("undefined")).toBeNull();
    client.close();
  });

  test("names the window and its time limit", async () => {
    const { port, asked } = startServer();
    const client = await connect(port, "settings");
    await client.evalJs("1", 1_234);
    client.close();
    expect(asked[1]).toMatchObject({
      what: "POST /wdio/eval",
      body: { window_label: "settings", timeout_ms: 1_234, element_refs: false },
    });
  });

  test("that throws says why, as an error that is not a timeout", async () => {
    const client = await connect(startServer().port);
    const error = await refusal(client.evalJs("(() => { throw new Error('timeout of mine'); })()"));
    client.close();
    expect(error).toBeInstanceOf(BridgeError);
    expect(error).not.toBeInstanceOf(BridgeTimeoutError);
    expect(error.message).toBe("script failed: timeout of mine");
  });

  // The two ways to run out of time: the plugin says so, or nobody answers.
  test("that takes too long is a timeout", async () => {
    const said = startServer((what) =>
      what === "POST /wdio/eval"
        ? Response.json({ error: "script timeout: Async script timed out" }, { status: 500 })
        : undefined,
    );
    const mute = startServer((what) =>
      what === "POST /wdio/eval" ? new Promise(() => {}) : undefined,
    );
    for (const { port } of [said, mute]) {
      const client = await connect(port);
      expect(await refusal(client.evalJs("1", 100))).toBeInstanceOf(BridgeTimeoutError);
      client.close();
    }
  });

  test("of an app that has closed fails at once, and says that nothing listens", async () => {
    const { port } = startServer();
    const client = await connect(port);
    servers.pop()!.stop(true);
    const error = await refusal(client.evalJs("1"));
    client.close();
    expect(error).not.toBeInstanceOf(BridgeTimeoutError);
    expect(error.message).toMatch(/\/wdio\/eval got no answer: (ECONN|Connection)/);
  });

  test("is not sent once the client is closed, and one on its way ends", async () => {
    const { port, asked } = startServer((what) =>
      what === "POST /wdio/eval" ? new Promise(() => {}) : undefined,
    );
    const client = await connect(port);
    const waiting = refusal(client.evalJs("1"));
    while (asked.length < 2) await Bun.sleep(5);
    client.close();
    expect(client.closed).toBe(true);
    expect((await waiting)).toBeInstanceOf(BridgeError);
    expect((await refusal(client.evalJs("2"))).message).toContain("closed");
    expect(asked.length).toBe(2);
  });
});

describe("a script the plugin runs twice", () => {
  for (const [name, script, outcome] of [
    ["that answers", "(() => { window.taps = (window.taps || 0) + 1; return window.taps; })()", { json: "1" }],
    ["that fails", "(() => { window.taps = (window.taps || 0) + 1; throw new Error('no'); })()", { failed: "no" }],
  ] as const) {
    test(`${name} has its effect once, and gives the same outcome`, async () => {
      const { window, ask } = page();
      const text = pageScript(script, "one");
      expect(await ask(text)).toEqual({ ok: true, value: outcome });
      expect(await ask(text)).toEqual({ ok: true, value: outcome });
      expect(window.taps).toBe(1);
      await ask(pageScript(script, "two"));
      expect(window.taps).toBe(2);
    });
  }

  test("each script the client sends is one of its own", async () => {
    const { port, window } = startServer();
    const client = await connect(port);
    for (let sent = 0; sent < 2; sent++) await client.evalJs("window.taps = (window.taps || 0) + 1");
    client.close();
    expect(window.taps).toBe(2);
  });

  test("the page keeps the last outcomes, not all", async () => {
    const { window, ask } = page();
    for (let id = 0; id < 60; id++) await ask(pageScript("1", String(id)));
    expect((window.__e2eTauriRuns as Map<string, unknown>).size).toBe(50);
  });

  test("the script sees the names of the page, not those of the guard", async () => {
    const { ask } = page();
    const names = "[typeof id, typeof run, typeof runs, typeof script, typeof say]";
    expect(await ask(pageScript(names, "one"))).toEqual({
      ok: true,
      value: { json: JSON.stringify(Array(5).fill("undefined")) },
    });
  });

  test("a body keeps the comment at its end away from what follows", () => {
    expect(asyncBody("1 // one")).toBe("return (1 // one\n);");
  });
});

describe("the windows of the app", () => {
  test("have their labels, and the one to test its title", async () => {
    const { port, asked } = startServer();
    const client = await connect(port);
    expect(await client.listWindows()).toEqual([
      { label: "main", title: "Sample App (e2e)" },
      { label: "second" },
    ]);
    await client.listWindows();
    client.close();
    // On Windows, it is the session that makes the page behave as if in front.
    const sessions = asked.filter(({ what }) => what === "POST /session");
    expect(sessions.map(({ body }) => body)).toEqual([
      {
        capabilities: {
          alwaysMatch: { "wdio:tauriServiceOptions": { windowLabel: "main" } },
        },
      },
    ]);
  });

  test("without the one to test, only have their labels", async () => {
    const { port, asked } = startServer((what, body) =>
      what === "POST /wdio/eval"
        ? Response.json(
            { error: `Window '${body.window_label}' not found. Available: [main, second]` },
            { status: 404 },
          )
        : undefined,
    );
    const client = await connect(port, "settings");
    expect(await client.listWindows()).toEqual([{ label: "main" }, { label: "second" }]);
    client.close();
    expect(asked.some(({ what }) => what === "POST /session")).toBe(false);
  });

  test("are none before the first one opens, or before its page loads", async () => {
    const none = startServer((what) =>
      what === "POST /wdio/eval"
        ? Response.json({ error: "Window 'main' not found. Available: []" }, { status: 404 })
        : undefined,
    );
    const blank = startServer();
    delete blank.window.__TAURI_INTERNALS__;
    for (const { port } of [none, blank]) {
      const client = await connect(port);
      expect(await client.listWindows()).toEqual([]);
      client.close();
    }
  });
});

describe("the other calls", () => {
  test("a command that is refused says which and why", async () => {
    const { port, invoked } = startServer();
    const client = await connect(port);
    const error = await refusal(client.invoke("add_note", { text: "Buy \"milk\"" }));
    expect(error.message).toBe("tauri invoke add_note failed: script failed: add_note not allowed");
    await refusal(client.emit("saved", { id: 1 }));
    client.close();
    expect(invoked).toEqual([
      ["add_note", { text: "Buy \"milk\"" }],
      ["plugin:event|emit", { event: "saved", payload: { id: 1 } }],
    ]);
  });

  test("resize adds what the frame takes, in CSS pixels", async () => {
    const { port, asked } = startServer();
    const client = await connect(port);
    await client.resize(620, 540);
    client.close();
    // The window is 490x670 and its inside 480x640.
    expect(asked.findLast(({ what }) => what.endsWith("window/rect"))?.body).toEqual({
      width: 630,
      height: 570,
    });
  });

  test("resize takes an outer size smaller than the inner one for no frame", async () => {
    const { port, asked } = startServer((what) =>
      what === "GET /session/s1/window/rect"
        ? Response.json({ value: { x: 0, y: 0, width: 0, height: 0 } })
        : undefined,
    );
    const client = await connect(port);
    await client.resize(620, 540);
    client.close();
    expect(asked.findLast(({ what }) => what.endsWith("window/rect"))?.body).toEqual({
      width: 620,
      height: 540,
    });
  });

  test("closing ends the session, for an app that stays open", async () => {
    const { port, asked } = startServer();
    const client = await connect(port);
    await client.listWindows();
    client.close();
    client.close();
    const ended = () => asked.filter(({ what }) => what === "DELETE /session/s1").length;
    for (let tries = 0; ended() === 0 && tries < 100; tries++) await Bun.sleep(10);
    expect(ended()).toBe(1);
  });
});

describe("the choice of the plugin", () => {
  test("a WebDriver server is asked first", async () => {
    const client = await connectPage("127.0.0.1", startServer().port, 2_000, "main");
    client.close();
    expect(client).toBeInstanceOf(WebDriverClient);
  });

  test("a bridge that answers no HTTP is used", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request, srv) =>
        srv.upgrade(request) ? undefined : new Response("", { status: 400 }),
      websocket: {
        message(ws, raw) {
          const { id } = JSON.parse(String(raw)) as { id: string };
          ws.send(JSON.stringify({ id, success: true, data: [] }));
        },
      },
    });
    servers.push(server);
    const client = await connectPage("127.0.0.1", server.port as number, 2_000, "main");
    client.close();
    expect(client).toBeInstanceOf(TauriBridgeClient);
  });

  for (const [name, answer] of [
    ["a page", () => new Response("<!doctype html>")],
    ["some other API", () => Response.json({ value: { up: true } })],
    ["nothing in particular", () => Response.json(null)],
    ["a refusal", () => Response.json({ value: { error: "unknown error", message: "Host is not accepted" } }, { status: 403 })],
  ] as const) {
    test(`a server that answers with ${name} is neither, and the error has both reasons`, async () => {
      const { port } = startServer(() => answer());
      const error = await refusal(connectPage("127.0.0.1", port, 2_000, "main"));
      expect(error.message).toMatch(/^WebDriver: .+; bridge: .+/);
      if (name === "a refusal") expect(error.message).toContain("Host is not accepted");
    });
  }

  test("the engine tests the app over WebDriver, and refuses one with another title", async () => {
    for (const [expectedTitle, message] of [
      ["Sample App (e2e)", undefined],
      ["Another (e2e)", /title is "Sample App \(e2e\)"/],
    ] as const) {
      const { port, window } = startServer();
      Object.assign(window, { performance: { getEntriesByType: () => [] } });
      const engine = tauri({
        mode: "attach",
        bridgePort: port,
        expectedTitle,
        ready: "true",
        readyTimeoutMs: 3_000,
      });
      const logs: string[] = [];
      const started = Promise.resolve(
        engine.init!({ log: (line: string) => logs.push(line), projectRoot: "." } as never),
      );
      if (message !== undefined) {
        expect((await refusal(started)).message).toMatch(message);
      } else {
        await started.catch((err: Error) => {
          // The fake page has no address: far enough to know what it talked to.
          expect(err.message).toContain("location");
        });
      }
      await engine.dispose!({} as never);
    }
  });
});
