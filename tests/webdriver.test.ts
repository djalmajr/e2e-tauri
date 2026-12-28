import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import http from "node:http";
import { connect as connectTo, createServer, type Socket } from "node:net";
import { BridgeError, BridgeTimeoutError, LostAnswerError, LostOutcomeError, ScriptRunner, TauriBridgeClient } from "../src/bridge.ts";
import { connectPage } from "../src/connect.ts";
import { tauri } from "../src/index.ts";
import * as script from "../src/script.ts";
import { answering, WebDriverClient } from "../src/webdriver.ts";

const { scriptFunction } = script;
const startScript = (text: string, id: string) => answering(script.startScript(text, id));
const outcomeScript = (id: string) => answering(script.outcomeScript(id, 1_000));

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
  mock.restore(); // Also when a test fails halfway.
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
    expect(await client.evalJs("({ then: (done) => done(9) })")).toBe(9); // A library's own kind.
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
        ? Response.json({ error: "script timeout: Script execution timed out" }, { status: 500 })
        : undefined,
    );
    const mute = startServer((what) =>
      what === "POST /wdio/eval" ? new Promise(() => {}) : undefined,
    );
    for (const { port } of [said, mute]) {
      const client = await connect(port);
      expect(await refusal(client.evalJs("1", 100))).toBeInstanceOf(BridgeTimeoutError);
      expect(await refusal(client.invoke("save", {}, 100))).toBeInstanceOf(BridgeTimeoutError);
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
    const error = await waiting;
    expect(error).toBeInstanceOf(BridgeError);
    expect(error).not.toBeInstanceOf(BridgeTimeoutError);
    expect(error.message).toContain("the client was closed");
    expect((await refusal(client.evalJs("2"))).message).toContain("closed");
    expect(asked.length).toBe(2);
  });
});

// On macOS, the one of Node 24.20 can end the process, and no test in Bun sees it.
test("the client does not use fetch", async () => {
  const { port } = startServer();
  const original = globalThis.fetch;
  globalThis.fetch = (() => {
    throw new Error("fetch was used");
  }) as never;
  try {
    const client = await connect(port);
    await client.listWindows();
    expect(await client.evalJs("1")).toBe(1);
    client.close();
  } finally {
    globalThis.fetch = original;
  }
});

describe("an answer of the server", () => {
  /** A server that writes the answer to a script by itself, byte by byte. */
  const raw = async (answer: (socket: Socket) => void) => {
    const server = createServer((socket) => {
      socket.on("error", () => {});
      socket.on("data", (request) => {
        if (!String(request).startsWith("GET /status")) return answer(socket);
        const body = '{"value":{"ready":true}}';
        socket.end(`HTTP/1.1 200 OK\r\ncontent-length: ${body.length}\r\nconnection: close\r\n\r\n${body}`);
      });
    });
    await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
    servers.push({ stop: () => server.close() });
    return connect((server.address() as { port: number }).port);
  };
  const body = Buffer.from(JSON.stringify({ value: { json: JSON.stringify("São João ✓") } }));
  const head = `HTTP/1.1 200 OK\r\ncontent-length: ${body.length}\r\nconnection: close\r\n\r\n`;

  test("keeps a character that comes in two parts", async () => {
    const inside = body.indexOf(Buffer.from("ã")) + 1;
    const client = await raw(async (socket) => {
      socket.write(Buffer.concat([Buffer.from(head), body.subarray(0, inside)]));
      await Bun.sleep(30);
      socket.end(body.subarray(inside));
    });
    expect(await client.evalJs("1")).toBe("São João ✓");
    client.close();
  });

  test("that comes in another protocol is an error at once", async () => {
    const other = "HTTP/1.1 101 Switching Protocols\r\nupgrade: other\r\nconnection: upgrade\r\n\r\n";
    const client = await raw((socket) => void socket.write(other));
    const from = performance.now();
    const error = await refusal(client.evalJs("1", 3_000));
    expect(performance.now() - from).toBeLessThan(1_500);
    expect(error).toBeInstanceOf(BridgeError);
    expect(error).not.toBeInstanceOf(BridgeTimeoutError);
    client.close();
  });

  test("that always stops halfway is asked for until the time is over, and the error says why", async () => {
    const half = Buffer.concat([Buffer.from(head), body.subarray(0, 10)]);
    let asked = 0;
    const client = await raw((socket) => {
      asked++;
      socket.write(half, () => setTimeout(() => socket.destroy(), 10));
    });
    const from = performance.now();
    const error = await refusal(client.evalJs("1", 1_000));
    client.close();
    expect(performance.now() - from).toBeLessThan(1_500);
    expect(error).toBeInstanceOf(BridgeTimeoutError);
    expect(error.message).toMatch(/^the script may have started, and gave no answer within 1000ms: \/wdio\/eval got no answer: /);
    // With a pause between two: not hundreds of them.
    expect(asked).toBeGreaterThan(2);
    expect(asked).toBeLessThan(12);
  });
});

describe("a connection that fails", () => {
  const TAP = "window.taps = (window.taps || 0) + 1";
  /**
   * The server behind a way that loses things: `lose` says, of each request
   * for `what`, if it does not arrive, or if its answer does not come back.
   */
  const losing = async (
    lose: (request: number) => "request" | "answer" | undefined,
    what = "POST /wdio/eval",
    screenshot: () => Answer = () => Response.json({ value: "cG5n" }),
  ) => {
    const { port, window, asked } = startServer((of) =>
      of === "GET /session/s1/screenshot" ? screenshot() : undefined,
    );
    let requests = 0;
    const way = createServer((near) => {
      near.on("error", () => {});
      near.once("data", (request) => {
        const lost = String(request).startsWith(`${what} HTTP`) ? lose(++requests) : undefined;
        if (lost === "request") return near.destroy();
        const far = connectTo(port, "127.0.0.1", () => far.write(request));
        far.on("error", () => near.destroy());
        near.on("data", (more) => far.write(more));
        far.on("data", (answer) => (lost === "answer" ? near.destroy() : near.write(answer)));
        far.on("end", () => near.end());
      });
    });
    await new Promise<void>((listening) => way.listen(0, "127.0.0.1", listening));
    servers.push({ stop: () => way.close() });
    const client = await connect((way.address() as { port: number }).port);
    return { client, window, asked, requests: () => requests, way };
  };

  for (const lost of ["request", "answer"] as const) {
    test(`as it asks for the outcome of a script, and loses the ${lost}, asks again`, async () => {
      const { client, window, requests } = await losing((request) => (request === 2 || request === 3 ? lost : undefined));
      expect(await client.evalJs(`(${TAP}, new Promise((done) => setTimeout(done, 50, "over")))`)).toBe("over");
      client.close();
      expect(window.taps).toBe(1);
      expect(requests()).toBe(4);
    });
  }

  for (const [kind, script] of [["at once", TAP], ["later", `Promise.resolve(${TAP})`]] as const) {
    test(`after a script that answers ${kind} ran gives its answer, and does not run it again`, async () => {
      const { client, window } = await losing((request) => (request === 1 ? "answer" : undefined));
      expect(await client.evalJs(script)).toBe(1);
      client.close();
      expect(window.taps).toBe(1);
    });
  }

  test("before a script arrives says that it may have started, and does not send it again", async () => {
    const { client, window, requests } = await losing((request) => (request === 1 ? "request" : undefined));
    const error = await refusal(client.evalJs(TAP, 3_000));
    client.close();
    expect(error).toBeInstanceOf(BridgeTimeoutError);
    expect(error.message).toMatch(/^the script may have started, and gave no answer: \/wdio\/eval got no answer: /);
    expect(window.taps).toBeUndefined();
    expect(requests()).toBe(2);
  });

  test("as the app closes, while a script waits, is an error at once", async () => {
    const { client, way } = await losing(() => undefined);
    const waiting = refusal(client.evalJs("new Promise(() => {})", 20_000));
    await Bun.sleep(100);
    way.close();
    const from = performance.now();
    const error = await waiting;
    client.close();
    expect(performance.now() - from).toBeLessThan(3_000);
    expect(error).toBeInstanceOf(BridgeTimeoutError);
    expect(error.message).toMatch(/^the script started, and gave no answer: \/wdio\/eval got no answer: (ECONNREFUSED|Connection)/);
  });

  /** Connections fail with `code` before they open, when `fails` says so of an attempt. */
  const closedWay = async (code: string, fails: (attempt: number) => boolean) => {
    const { port, window, asked } = startServer();
    const client = await connect(port);
    const { request } = http;
    const attempts: number[] = [];
    const spy = spyOn(http, "request").mockImplementation(((...args: Parameters<typeof request>) => {
      if (!fails(attempts.push(performance.now()))) return request(...args);
      const sent = Object.assign(new EventEmitter(), { end() {} });
      setTimeout(() => sent.emit("error", Object.assign(new Error(code), { code, syscall: "connect" })));
      return sent;
    }) as never);
    const end = () => {
      spy.mockRestore();
      client.close();
    };
    const evals = () => asked.filter(({ what }) => what === "POST /wdio/eval").length;
    return { client, window, evals, attempts, end };
  };

  // Nothing was sent, so even a script is sent again.
  for (const code of ["ETIMEDOUT", "ECONNRESET", "ECONNABORTED", "EPIPE"]) {
    test(`with ${code} before it opens is made again, with a pause between two`, async () => {
      const way = await closedWay(code, (attempt) => attempt < 4);
      expect(await way.client.evalJs(TAP)).toBe(1);
      way.end();
      expect([way.window.taps, way.evals(), way.attempts.length]).toEqual([1, 1, 4]);
      expect(way.attempts[3]! - way.attempts[0]!).toBeGreaterThan(250);
    });
  }

  test("with ECONNREFUSED before it opens is an error at once", async () => {
    const way = await closedWay("ECONNREFUSED", () => true);
    const error = await refusal(way.client.evalJs(TAP));
    way.end();
    expect(error).not.toBeInstanceOf(BridgeTimeoutError);
    expect(error.message).toBe("script failed: /wdio/eval got no answer: ECONNREFUSED");
    expect(way.attempts.length).toBe(1);
  });

  for (const [when, limit, most] of [["its time is over", 300, 700], ["it keeps failing", 20_000, 4_000]] as const) {
    test(`that never opens is an error when ${when}, and nothing may have happened`, async () => {
      const way = await closedWay("ETIMEDOUT", () => true);
      const from = performance.now();
      const error = await refusal(way.client.evalJs(TAP, limit));
      way.end();
      expect(performance.now() - from).toBeLessThan(most);
      expect(error).not.toBeInstanceOf(BridgeTimeoutError);
      expect(error.message).toBe("script failed: /wdio/eval got no answer: ETIMEDOUT");
    });
  }

  test("sends nothing after the time of the script is over, or after it was cancelled", async () => {
    // The connection opens again while it waits to try again.
    for (const cancelled of [false, true]) {
      const run = new AbortController();
      const reason = new Error("the test ended");
      const way = await closedWay("ETIMEDOUT", (attempt) => {
        if (cancelled) run.abort(reason);
        return attempt === 1;
      });
      const error = await refusal(way.client.evalJs(TAP, cancelled ? 5_000 : 50, run.signal));
      if (cancelled) expect(error).toBe(reason);
      else expect(error.message).toBe("script failed: /wdio/eval got no answer: ETIMEDOUT");
      await Bun.sleep(200);
      way.end();
      expect([way.window.taps, way.evals()]).toEqual([undefined, 0]);
    }
  });

  test("that keeps losing the answers ends long before the time of the script", async () => {
    // As when the app is gone, and something before it still takes the connections.
    const { client } = await losing((request) => (request > 1 ? "request" : undefined));
    const from = performance.now();
    const error = await refusal(client.evalJs("new Promise(() => {})", 20_000));
    client.close();
    expect(performance.now() - from).toBeLessThan(4_500);
    expect(error).toBeInstanceOf(BridgeTimeoutError);
    expect(error.message).toMatch(/^the script started, and gave no answer: \/wdio\/eval got no answer: /);
  });

  /** What the engine asks without a script, and what each of them gives when nothing is lost. */
  const picture = async (client: WebDriverClient) => String(await client.screenshot());
  const size = (client: WebDriverClient) => client.resize(620, 540);
  const windows = async (client: WebDriverClient) => (await client.listWindows()).length;
  const PLAIN = [
    ["a screenshot", "GET /session/s1/screenshot", picture, "png"],
    ["the size of the window", "GET /session/s1/window/rect", size, undefined],
    ["a resize", "POST /session/s1/window/rect", size, undefined],
    ["a session", "POST /session", windows, 2],
  ] as const;

  for (const [name, what, call, gives] of PLAIN) {
    for (const lost of ["request", "answer"] as const) {
      test(`as it asks for ${name}, and loses the ${lost}, asks again`, async () => {
        const { client, asked, requests } = await losing((request) => (request < 3 ? lost : undefined), what);
        expect(await call(client)).toBe(gives as never);
        client.close();
        expect(requests()).toBe(3);
        // The app got each one, or only the last, and always the same.
        const got = asked.filter((one) => one.what === what);
        expect(got.length).toBe(lost === "answer" ? 3 : 1);
        for (const { body } of got) expect(body).toEqual(got[0]!.body);
      });
    }
  }

  test("that keeps losing a screenshot is an error that says why, after 3 s", async () => {
    const { client } = await losing(() => "request", "GET /session/s1/screenshot");
    const from = performance.now();
    const error = await refusal(client.screenshot(20_000));
    client.close();
    expect(performance.now() - from).toBeGreaterThan(2_500);
    expect(performance.now() - from).toBeLessThan(4_500);
    expect(error).toBeInstanceOf(LostAnswerError);
    expect(error.message).toMatch(/^\/session\/s1\/screenshot got no answer: /);
  });

  test("does not give a screenshot more time than it had", async () => {
    const { client, requests } = await losing(() => "request", "GET /session/s1/screenshot");
    const from = performance.now();
    expect(await refusal(client.screenshot(300))).toBeInstanceOf(BridgeError);
    client.close();
    expect(performance.now() - from).toBeLessThan(1_000);
    expect(requests()).toBeLessThan(5);

    // The second one arrives, and has what is left.
    const busy = await losing(
      (request) => (request === 1 ? "request" : undefined),
      "GET /session/s1/screenshot",
      () => new Promise(() => {}),
    );
    const error = await refusal(busy.client.screenshot(300));
    busy.client.close();
    expect(error).toBeInstanceOf(BridgeTimeoutError);
    expect(Number(/within (\d+)ms$/.exec(error.message)?.[1])).toBeLessThanOrEqual(200);
  });

  test("with ECONNREFUSED is an error of a screenshot at once", async () => {
    const way = await closedWay("ECONNREFUSED", () => true);
    const error = await refusal(way.client.screenshot());
    way.end();
    expect(error.message).toBe("/session got no answer: ECONNREFUSED");
    expect(way.attempts.length).toBe(1);
  });

  for (const [step, what] of [
    ["session", "POST /session"],
    ["size", "GET /session/s1/window/rect"],
    ["script", "POST /wdio/eval"],
    ["last request", "POST /session/s1/window/rect"],
  ] as const) {
    test(`does not go on with a resize that lost its ${step} after the test ended`, async () => {
      const run = new AbortController();
      const reason = new Error("the test ended");
      const { client, asked, requests } = await losing(() => {
        run.abort(reason);
        return "request";
      }, what);
      expect(await refusal(client.resize(620, 540, run.signal))).toBe(reason);
      await Bun.sleep(300);
      client.close();
      expect(requests()).toBe(1);
      expect(asked.some((one) => one.what === "POST /session/s1/window/rect")).toBe(false);
    });
  }

  test("twice, more than 3 s apart, does not end a script when it worked in between", async () => {
    const lost = () => Promise.reject(new LostAnswerError("lost"));
    const inBetween = {
      "the page answers": () => Promise.resolve({ pending: true }),
      "the page is busy": () => Promise.reject(new BridgeTimeoutError("busy")),
    };
    const ends = Object.entries(inBetween).map(async ([name, works]) => {
      const answers = [
        async () => ({ pending: true }), // It started.
        lost,
        () => Bun.sleep(3_200).then(works),
        lost,
        async () => ({ json: '"over"' }),
      ];
      const scripts = new ScriptRunner(() => answers.shift()!());
      return [name, await scripts.run("later()", 20_000).catch((err: Error) => err.message)];
    });
    expect(await Promise.all(ends)).toEqual(Object.keys(inBetween).map((name) => [name, "over"]));
  });

  test("after a script started is not to blame for the page that loads later", async () => {
    const { client, window } = await losing((request) => (request === 1 ? "answer" : undefined));
    const waiting = refusal(client.evalJs("new Promise(() => {})", 20_000));
    await Bun.sleep(900); // It was asked again, and the page knows it.
    delete window.__e2eTauriRuns;
    const error = await waiting;
    client.close();
    expect(error.message).toBe("the script started, and gave no answer: another page loaded");
  });
});

describe("a script the plugin sends twice", () => {
  const TAP = "window.taps = (window.taps || 0) + 1";
  const PENDING = { ok: true, value: { pending: true } };

  for (const [name, script, outcome] of [
    ["that answers", TAP, { json: "1" }],
    ["that fails", `(() => { ${TAP}; throw new Error('no'); })()`, { failed: "no" }],
  ] as const) {
    test(`${name} has its effect once, and gives the same outcome`, async () => {
      const { window, ask } = page();
      const text = startScript(script, "one");
      expect(await ask(text)).toEqual({ ok: true, value: outcome });
      expect(await ask(text)).toEqual({ ok: true, value: outcome });
      expect(window.taps).toBe(1);
      await ask(startScript(script, "two"));
      expect(window.taps).toBe(2);
    });
  }

  for (const [name, script, outcome] of [
    ["that waits", `(${TAP}, new Promise((done) => (window.end = done)))`, { json: '"over"' }],
    ["that waits and fails", `(${TAP}, new Promise((_, fail) => (window.end = fail)))`, { failed: "over" }],
    ["with an `await`", `${TAP}; return await new Promise((done) => (window.end = done));`, { json: '"over"' }],
  ] as const) {
    test(`${name} has its effect once, and its outcome can be asked twice`, async () => {
      const { window, ask } = page();
      const text = startScript(script, "one");
      expect(await ask(text)).toEqual(PENDING);
      expect(await ask(text)).toEqual(PENDING);
      const asked = [ask(outcomeScript("one")), ask(outcomeScript("one"))];
      (window.end as (value: string) => void)("over");
      const answer = { ok: true, value: outcome };
      expect(await Promise.all([...asked, ask(outcomeScript("one"))])).toEqual([answer, answer, answer]);
      expect(window.taps).toBe(1);
    });
  }

  // What comes later can be lost with the page, after the script had its effect.
  test("answers before it gives the page back", () => {
    for (const script of ["1", "(() => { throw 1; })()", "new Promise(() => {})", "await 1;"]) {
      let answers = 0;
      const text = startScript(script, "one");
      new Function("window", "done", `(function () { ${text} }).apply(null, [done]);`)({}, () => answers++);
      expect([script, answers]).toEqual([script, 1]);
    }
  });

  test("each script the client sends is one of its own", async () => {
    const { port, window } = startServer();
    const client = await connect(port);
    for (let sent = 0; sent < 2; sent++) await client.evalJs(TAP);
    client.close();
    expect(window.taps).toBe(2);
  });

  test("the page keeps the last outcomes, and any script still running", async () => {
    const { window, ask } = page();
    const slow = startScript(`(${TAP}, new Promise((done) => (window.end = done)))`, "slow");
    await ask(slow);
    for (let id = 0; id < 250; id++) await ask(startScript("1", String(id)));
    expect(await ask(slow)).toEqual(PENDING);
    (window.end as (value: string) => void)("over");
    expect(await ask(outcomeScript("slow"))).toEqual({ ok: true, value: { json: '"over"' } });
    expect(window.taps).toBe(1);
    expect(Object.keys((window.__e2eTauriRuns as { byId: object }).byId)).toHaveLength(200);
  });

  test("the script sees the names of the page, not those of the guard", async () => {
    const names = "[typeof id, typeof run, typeof runs, typeof give, typeof script, typeof errorOf]";
    const seen = JSON.stringify(Array(6).fill("undefined"));
    expect(await page().ask(startScript(names, "one"))).toEqual({ ok: true, value: { json: seen } });
  });

  test("a comment at the end of the script stays away from what follows", () => {
    expect(scriptFunction("1 // one")).toBe("() => { return (1 // one\n); }");
    expect(scriptFunction("let n; // one")).toBe("() => { let n; // one\n}");
  });

  /**
   * An app whose page loads again as the client sends `TAP`. `load` answers
   * that request; from then on, the new page does.
   */
  const reloading = async (load: (body: any, before: any, next: any) => Answer) => {
    const next = page();
    let loaded = false;
    const answerOf = async ({ ask }: { ask: typeof next.ask }, body: any) =>
      Response.json({ value: ((await ask(body.script)) as { value: unknown }).value });
    const old = page();
    const { port } = startServer(async (what, body) => {
      if (what !== "POST /wdio/eval") return undefined;
      if (loaded) return answerOf(next, body);
      if (!body.script.includes(TAP)) return undefined;
      loaded = true;
      return load(body, (b = body) => answerOf(old, b), (b = body) => answerOf(next, b));
    });
    const client = await connect(port);
    return { client, taps: () => ({ before: old.window.taps, next: next.window.taps }) };
  };

  test("runs in the page that loads instead, however late it opens", async () => {
    // What the plugin does on macOS: no page took it, and it tries again.
    const { client, taps } = await reloading(async (_, __, next) => {
      await Bun.sleep(800);
      return next();
    });
    expect(await client.evalJs(TAP)).toBe(1);
    client.close();
    expect(taps()).toEqual({ before: undefined, next: 1 });
  });

  test("does not run again in the page that loads while it waits", async () => {
    const { client, taps } = await reloading((_, before) => before());
    const error = await refusal(client.evalJs(`(${TAP}, new Promise(() => {}))`));
    expect(error).toBeInstanceOf(BridgeTimeoutError); // It may have happened, and it did.
    expect(error.message).toBe("the script started, and gave no answer: another page loaded");
    expect(taps()).toEqual({ before: 1, next: undefined });
    // What is sent from now on is for the new page.
    expect(await client.evalJs(TAP)).toBe(1);
    client.close();
  });

  // On Linux, a load ends the request that waits, with an error.
  test("that started and ends in an error of the plugin may have happened", async () => {
    let sent = 0;
    const { port } = startServer((what) =>
      what === "POST /wdio/eval" && ++sent === 2
        ? Response.json({ error: "javascript error: cancelled" }, { status: 500 })
        : undefined,
    );
    const client = await connect(port);
    const error = await refusal(client.invoke("save"));
    client.close();
    expect(error).toBeInstanceOf(BridgeTimeoutError);
    expect(error.message).toContain("the script started, and gave no answer: javascript error: cancelled");
  });

  // `ready` keeps what the page said before, unless it is known why this one gives nothing.
  for (const [what, outcome, isKnown, why] of [
    ["is only late", () => ({ pending: true }), false, /gave no answer within 200ms$/],
    ["is late, and the connection fails", () => { throw new LostAnswerError("dropped"); }, true, /within 200ms: dropped$/],
    ["cannot be asked for", () => { throw new BridgeError("refused"); }, true, /gave no answer: refused$/],
    ["went with its page", () => ({ lost: true }), true, /: another page loaded$/],
  ] as const) {
    test(`that started says whether it is known why, when its outcome ${what}`, async () => {
      let asked = 0;
      const runner = new ScriptRunner(async () => (++asked === 1 ? { pending: true } : (await Bun.sleep(10), outcome())));
      const error = await refusal(runner.run("1", 200));
      expect(error).toBeInstanceOf(BridgeTimeoutError);
      expect(error instanceof LostOutcomeError).toBe(isKnown);
      expect(error.message).toMatch(why);
    });
  }

  test("has one time limit, for its start and for its outcome", async () => {
    const { port, asked } = startServer(async (what, body) => {
      if (what !== "POST /wdio/eval") return undefined;
      const starts = body.timeout_ms > 200;
      await Bun.sleep(starts ? 120 : body.timeout_ms);
      return Response.json(
        starts ? { value: { pending: true } } : { error: "script timeout: late" },
        { status: starts ? 200 : 500 },
      );
    });
    const client = await connect(port);
    expect(await refusal(client.evalJs("1", 300))).toBeInstanceOf(BridgeTimeoutError);
    client.close();
    const limits = asked.slice(1).map(({ body }) => body.timeout_ms);
    expect(limits[0]).toBe(300);
    expect(limits[1]).toBeGreaterThan(0);
    expect(limits[1]).toBeLessThanOrEqual(180);
    expect(limits.length).toBe(2);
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

  test("a server that sends elsewhere is not followed", async () => {
    const good = startServer();
    const { port } = startServer((what) =>
      Response.redirect(`http://127.0.0.1:${good.port}${what.split(" ")[1]}`, 307),
    );
    await refusal(connectPage("127.0.0.1", port, 2_000, "main"));
    expect(good.asked).toEqual([]);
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
