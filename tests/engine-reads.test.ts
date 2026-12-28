import { afterEach, describe, expect, test } from "bun:test";
import { EngineError } from "e2e/engine";
import {
  BridgeError,
  BridgeTimeoutError,
  TauriBridgeClient,
} from "../src/bridge.ts";
import { tauri } from "../src/index.ts";

/**
 * Engine-level tests against a fake bridge (Bun.serve websocket on an
 * ephemeral port), for what needs no real app:
 * timeout classification in locate/observe, identity-guard
 * aftermath, reload-mark freshness.
 */

type Mode =
  | "slow-reader"
  | "timeout-word-error"
  | "empty-reader"
  | "owner-title"
  | "mark-fails"
  | "mark-not-written"
  | "mark-ok-never-fresh"
  | "page-comes-by-itself"
  | "late-window"
  | "never-window"
  | "evaluates"
  | "with-text"
  | "text-none"
  | "text-moved"
  | "text-always-moved"
  | "text-null"
  | "text-slow"
  | "busy"
  | "frozen";

let server: ReturnType<typeof Bun.serve> | null = null;

/** The script as the engine wrote it, inside what the client adds. */
const ownScript = (sent: string) =>
  /\}\)\((?:async )?\(\) => \{ (?:return \(([^]*)\n\); |([^]*)\n)\}, "[-\w]+"\); \}\)\(\)$/.exec(sent)?.slice(1).find((text) => text !== undefined) ?? sent;

const READER_MARKER = "__e2eTauriNextId";

function startFakeBridge(mode: Mode): {
  port: number;
  state: { windowCalls: number; textCalls: number; marks: number; probes: number; wiped: number; events: string[] };
} {
  let pageMark: string | null = null;
  const state = { windowCalls: 0, textCalls: 0, marks: 0, probes: 0, wiped: 0, events: [] as string[] };
  // A busy page leaves the first request of each kind without an answer.
  const ignored = new Set<string>();
  const ignores = (kind: string) =>
    mode === "busy" && !ignored.has(kind) && ignored.add(kind).has(kind);
  server = Bun.serve({
    // On every interface, another process could take 127.0.0.1 on this port.
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, srv) {
      if (srv.upgrade(req, { data: {} })) return undefined;
      return new Response("nope", { status: 404 });
    },
    websocket: {
      message(ws, raw) {
        const msg = JSON.parse(String(raw)) as {
          id: string;
          command: string;
          args?: { script?: string };
        };
        const script = ownScript(msg.args?.script ?? "");
        const reply = (data: unknown) =>
          ws.send(
            JSON.stringify({
              id: msg.id,
              success: true,
              data: msg.command === "execute_js" ? { json: JSON.stringify(data) } : data,
            }),
          );
        const fail = (error: string) =>
          ws.send(JSON.stringify({ id: msg.id, success: true, data: { __mcp_error__: error } }));
        if (msg.command === "list_windows") {
          state.windowCalls += 1;
          if (
            mode === "never-window" ||
            (mode === "late-window" && state.windowCalls <= 2)
          ) {
            reply([]);
            return;
          }
          reply([
            {
              label: "main",
              title: mode === "owner-title" ? "Sample App" : "Sample App (e2e)",
              url: "http://127.0.0.1:9323/",
            },
          ]);
          return;
        }
        if (msg.command !== "execute_js") {
          reply(null);
          return;
        }
        const respond = () => {
          if (script.includes("getEntriesByType") || script === "location.protocol + '//' + location.host") {
            reply("app://localhost/");
            return;
          }
          if (mode === "frozen" && script.includes("entryPendingCount")) return;
          if (script.includes("__e2eTauriFound || {}")) {
            state.textCalls += 1;
            if (mode === "text-slow" || ignores("text")) return;
            if (mode === "text-null" && state.textCalls === 1) {
              reply(null);
              return;
            }
            // The page loads again between the first tree and its text.
            const moved =
              mode === "text-always-moved" || (mode === "text-moved" && state.textCalls === 1);
            reply([mode === "text-none" ? null : !moved && "Slow heading and its subtitle"]);
            return;
          }
          if (mode === "evaluates") {
            // What the page's own engine makes of the expression.
            try {
              reply(new Function(`return (${script});`)());
            } catch (err) {
              fail((err as Error).message);
            }
            return;
          }
          const reloads = script.includes("location.reload");
          if (script.includes("localStorage.clear()") && !reloads) {
            state.events.push("clear");
          }
          if (reloads) {
            state.events.push("reload");
            if (script.includes("localStorage.clear()")) state.wiped += 1;
            // The page that came by itself keeps answering for a moment.
            if (mode === "page-comes-by-itself") {
              pageMark = /__e2eTauriPageMark = "([^"]+)"/.exec(script)?.[1] ?? null;
              setTimeout(() => (pageMark = null), 500);
            } else if (mode !== "mark-ok-never-fresh") pageMark = null;
          }
          if (script.includes(READER_MARKER)) {
            if (ignores("reader")) return;
            if (mode === "timeout-word-error") {
              fail("execution timeout inside page");
              return;
            }
            reply({
              nodes:
                mode === "empty-reader"
                  ? []
                  : [
                      {
                        ref: { id: "n1", revision: "" },
                        role: "heading",
                        name: "Slow heading",
                        text: "Slow heading",
                      },
                    ],
              truncated: false,
              title: "Sample App",
              url: "http://127.0.0.1:9323/",
              viewport: { width: 800, height: 600 },
            });
            return;
          }
          if (script.includes("window.__e2eTauriPageMark =") && !reloads) {
            if (ignores("mark")) return;
            if (mode === "mark-fails") {
              fail("mark write failed");
              return;
            }
            const match = /__e2eTauriPageMark = "([^"]+)"/.exec(script);
            // mark-not-written: the write reports success but does not
            // persist; the read-back probe must catch it.
            state.marks += 1;
            const lost =
              mode === "mark-not-written" || (mode === "page-comes-by-itself" && state.marks < 3);
            pageMark = lost ? null : (match?.[1] ?? null);
            reply("app://localhost/");
            return;
          }
          if (script.includes("location.reload")) {
            reply("reloading");
            return;
          }
          if (script.includes("mark: window.__e2eTauriPageMark")) {
            // mark-ok-never-fresh: the old page keeps answering with
            // the mark the (undispatched) reload was supposed to clear.
            state.probes += 1;
            reply({ ready: true, mark: pageMark });
            return;
          }
          if (script.includes("window.__e2eTauriPageMark || null")) {
            reply(pageMark);
            return;
          }
          reply(true);
        };
        if (mode === "slow-reader" && script.includes(READER_MARKER)) {
          setTimeout(respond, 1_200);
        } else {
          respond();
        }
      },
    },
  });
  return { port: server.port as number, state };
}

afterEach(() => {
  server?.stop(true);
  server = null;
});

const info = {
  signal: new AbortController().signal,
  log: () => {},
} as never;

const headingExpr = {
  kind: "query",
  query: {
    kind: "role",
    value: { kind: "string", value: "heading", exact: true },
  },
} as never;

const ctx = (timeoutMs: number) => ({ timeoutMs }) as never;

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return "RESOLVED";
  } catch (err) {
    return (err as EngineError).code ?? "NO_CODE";
  }
}

describe("locate/observe timeout classification", () => {
  test("a slow reader throws OPERATION_TIMEOUT from locate and observe, never []", async () => {
    const fake = startFakeBridge("slow-reader");
    const engine = tauri({
      bridgePort: fake.port,
      readyTimeoutMs: 10_000,
      mode: "attach",
      expectedTitle: "Sample App (e2e)",
      ready: "document.readyState === 'complete'",
    });
    await engine.init!(info);
    try {
      const locateCode = await codeOf(engine.locate!(headingExpr, ctx(300)));
      expect(locateCode).toBe("OPERATION_TIMEOUT");
      const observeCode = await codeOf(engine.observe!(ctx(300)));
      expect(observeCode).toBe("OPERATION_TIMEOUT");
    } finally {
      await engine.dispose!({} as never).catch(() => {});
    }
  });

  test("a page error merely containing the word 'timeout' is ENGINE_FAILURE, not [] and not OPERATION_TIMEOUT", async () => {
    const fake = startFakeBridge("timeout-word-error");
    const engine = tauri({
      bridgePort: fake.port,
      readyTimeoutMs: 10_000,
      mode: "attach",
      expectedTitle: "Sample App (e2e)",
      ready: "document.readyState === 'complete'",
    });
    await engine.init!(info);
    try {
      const locateCode = await codeOf(engine.locate!(headingExpr, ctx(5_000)));
      expect(locateCode).toBe("ENGINE_FAILURE");
      const observeCode = await codeOf(engine.observe!(ctx(5_000)));
      expect(observeCode).toBe("ENGINE_FAILURE");
    } finally {
      await engine.dispose!({} as never).catch(() => {});
    }
  });

  // Mutations captured: the second read without the time left, or as a failure.
  test("a text that never comes is OPERATION_TIMEOUT within the operation's time", async () => {
    const engine = tauri({
      bridgePort: startFakeBridge("text-slow").port,
      mode: "attach",
      expectedTitle: "Sample App (e2e)",
      ready: "true",
    });
    await engine.init!(info);
    try {
      const started = performance.now();
      expect(await codeOf(engine.locate!(headingExpr, ctx(300)))).toBe("OPERATION_TIMEOUT");
      expect(performance.now() - started).toBeLessThan(1_500);
    } finally {
      await engine.dispose!({} as never).catch(() => {});
    }
  });

  // Mutations captured: a single request for the tree, the text or the mark.
  test("a page that is busy for one request is asked again", async () => {
    const engine = tauri({
      bridgePort: startFakeBridge("busy").port,
      mode: "attach",
      expectedTitle: "Sample App (e2e)",
      ready: "true",
    });
    await engine.init!(info);
    try {
      const [[heading]] = await Promise.all([
        engine.locate!(headingExpr, ctx(20_000)),
        engine.session!.restart!(ctx(20_000)),
      ]);
      expect(heading?.text).toBe("Slow heading and its subtitle");
    } finally {
      await engine.dispose!({} as never).catch(() => {});
    }
  }, 20_000);

  // Mutations captured: waiting for the answer after the cancellation.
  for (const mode of ["text-slow", "frozen"] as const) test(`cancelling while the page is busy is CANCELLED at once (${mode})`, async () => {
    const engine = tauri({
      bridgePort: startFakeBridge(mode).port,
      mode: "attach",
      expectedTitle: "Sample App (e2e)",
      ready: "true",
    });
    await engine.init!(info);
    try {
      const run = new AbortController();
      setTimeout(() => run.abort(), 100);
      const started = performance.now();
      const context = { timeoutMs: 4_000, signal: run.signal } as never;
      expect(await codeOf(engine.locate!(headingExpr, context))).toBe("CANCELLED");
      expect(performance.now() - started).toBeLessThan(1_500);
    } finally {
      await engine.dispose!({} as never).catch(() => {});
    }
  });

  // Mutation captured: reading again after the cancellation.
  test("cancelling while the page keeps changing is CANCELLED", async () => {
    const engine = tauri({
      bridgePort: startFakeBridge("text-always-moved").port,
      mode: "attach",
      expectedTitle: "Sample App (e2e)",
      ready: "true",
    });
    await engine.init!(info);
    try {
      const run = new AbortController();
      setTimeout(() => run.abort(), 100);
      const located = engine.locate!(headingExpr, {
        timeoutMs: 2_000,
        signal: run.signal,
      } as never);
      expect(await codeOf(located)).toBe("CANCELLED");
    } finally {
      await engine.dispose!({} as never).catch(() => {});
    }
  });

  // Mutations captured: answering with the text of the tree, or of a tree whose
  // page is gone.
  for (const [mode, text] of [
    ["with-text", "Slow heading and its subtitle"],
    ["text-moved", "Slow heading and its subtitle"],
    ["text-null", "Slow heading and its subtitle"],
    ["text-none", "Slow heading"],
  ] as const) {
    test(`locate answers with the rendered text, or that of the tree (${mode})`, async () => {
      const engine = tauri({
        bridgePort: startFakeBridge(mode).port,
        mode: "attach",
        expectedTitle: "Sample App (e2e)",
        ready: "true",
      });
      await engine.init!(info);
      try {
        const [heading] = await engine.locate!(headingExpr, ctx(5_000));
        expect(heading?.text).toBe(text);
        expect(heading?.name).toBe("Slow heading");
      } finally {
        await engine.dispose!({} as never).catch(() => {});
      }
    });
  }

  test("a completed read with no matches returns [] (negative control)", async () => {
    const fake = startFakeBridge("empty-reader");
    const engine = tauri({
      bridgePort: fake.port,
      readyTimeoutMs: 10_000,
      mode: "attach",
      expectedTitle: "Sample App (e2e)",
      ready: "document.readyState === 'complete'",
    });
    await engine.init!(info);
    try {
      await expect(engine.locate!(headingExpr, ctx(5_000))).resolves.toEqual(
        [],
      );
    } finally {
      await engine.dispose!({} as never).catch(() => {});
    }
  });

  test("the bridge client distinguishes its own timeout from a page error structurally", async () => {
    const slow = startFakeBridge("slow-reader");
    const slowClient = await TauriBridgeClient.connect(
      "127.0.0.1",
      slow.port,
      2_000,
    );
    const slowErr = await slowClient
      .evalJs("reader.__e2eTauriNextId", 200)
      .catch((e: unknown) => e);
    expect(slowErr).toBeInstanceOf(BridgeTimeoutError);
    slowClient.close();
    server?.stop(true);

    const wordy = startFakeBridge("timeout-word-error");
    const wordyClient = await TauriBridgeClient.connect(
      "127.0.0.1",
      wordy.port,
      2_000,
    );
    const pageErr = await wordyClient
      .evalJs("reader.__e2eTauriNextId", 2_000)
      .catch((e: unknown) => e);
    expect(pageErr).toBeInstanceOf(BridgeError);
    expect(pageErr).not.toBeInstanceOf(BridgeTimeoutError);
    wordyClient.close();
  });
});

describe("identity guard aftermath", () => {
  test("after a refused init, observe throws INVALID_STATE instead of reading the refused bridge", async () => {
    const fake = startFakeBridge("owner-title");
    const engine = tauri({
      bridgePort: fake.port,
      readyTimeoutMs: 5_000,
      mode: "attach",
      expectedTitle: "Sample App (e2e)",
      ready: "document.readyState === 'complete'",
    });
    expect(await codeOf(engine.init!(info))).toBe("INVALID_STATE");
    expect(await codeOf(engine.observe!(ctx(5_000)))).toBe("INVALID_STATE");
    await engine.dispose!({} as never).catch(() => {});
  });
});

test("an app that nobody opened is an error that says where, for how long, and who opens it", async () => {
  // Nothing listens on the port of a server that has stopped.
  const { port } = startFakeBridge("evaluates");
  server!.stop(true);
  const engine = tauri({
    bridgePort: port,
    readyTimeoutMs: 500,
    mode: "attach",
    expectedTitle: "Sample App (e2e)",
    ready: "true",
  });
  const error: Error = await engine.init!(info).then(() => null, (err) => err);
  expect(error.message).toContain(`cannot connect to the app at 127.0.0.1:${port} within 500ms`);
  expect(error.message).toContain("Attach mode never starts the app: start it before the run.");
  await engine.dispose!({} as never);
});

describe("identity window retry", () => {
  test("init waits for a window that appears after empty responses", async () => {
    const fake = startFakeBridge("late-window");
    const engine = tauri({
      bridgePort: fake.port,
      readyTimeoutMs: 2_000,
      mode: "attach",
      expectedTitle: "Sample App (e2e)",
      ready: "document.readyState === 'complete'",
    });
    await engine.init!(info);
    expect(fake.state.windowCalls).toBeGreaterThanOrEqual(3);
    await engine.dispose!({} as never).catch(() => {});
  });

  test("init rejects a missing window at the deadline and leaves no client", async () => {
    const fake = startFakeBridge("never-window");
    const engine = tauri({
      bridgePort: fake.port,
      readyTimeoutMs: 400,
      mode: "attach",
      expectedTitle: "Sample App (e2e)",
      ready: "document.readyState === 'complete'",
    });
    const err = await engine.init!(info).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EngineError);
    expect((err as EngineError).code).toBe("INVALID_STATE");
    expect((err as Error).message).toContain('no window labelled "main"');
    expect(await codeOf(engine.observe!(ctx(5_000)))).toBe("INVALID_STATE");
    await engine.dispose!({} as never).catch(() => {});
  }, 2_000);
});

describe("resetOnStart", () => {
  test("resetOnStart wipes storage through a reload before the first observation", async () => {
    const fake = startFakeBridge("empty-reader");
    const engine = tauri({
      bridgePort: fake.port,
      readyTimeoutMs: 2_000,
      mode: "attach",
      expectedTitle: "Sample App (e2e)",
      ready: "document.readyState === 'complete'",
      resetOnStart: true,
    });
    await engine.init!(info);
    expect(fake.state.events).toEqual(["clear", "reload"]);
    await engine.dispose!({} as never).catch(() => {});
  });

  test("negative control: without resetOnStart, init does not wipe storage", async () => {
    const fake = startFakeBridge("empty-reader");
    const engine = tauri({
      bridgePort: fake.port,
      readyTimeoutMs: 2_000,
      mode: "attach",
      expectedTitle: "Sample App (e2e)",
      ready: "document.readyState === 'complete'",
    });
    await engine.init!(info);
    expect(fake.state.events).toEqual([]);
    await engine.dispose!({} as never).catch(() => {});
  });
});

describe("reload freshness requires the mark", () => {
  test("a failed mark write makes restart an error, not a fresh page", async () => {
    const fake = startFakeBridge("mark-fails");
    const engine = tauri({
      bridgePort: fake.port,
      readyTimeoutMs: 5_000,
      mode: "attach",
      expectedTitle: "Sample App (e2e)",
      ready: "document.readyState === 'complete'",
    });
    await engine.init!(info);
    const err = await engine.session!.restart!({} as never).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EngineError);
    expect((err as EngineError).code).toBe("INVALID_STATE");
    expect((err as Error).message).toContain("reload mark");
    await engine.dispose!({} as never).catch(() => {});
  });

  test("a mark write that does not persist is caught by the read-back", async () => {
    const fake = startFakeBridge("mark-not-written");
    const engine = tauri({
      bridgePort: fake.port,
      readyTimeoutMs: 5_000,
      mode: "attach",
      expectedTitle: "Sample App (e2e)",
      ready: "document.readyState === 'complete'",
    });
    await engine.init!(info);
    const err = await engine.session!.restart!({} as never).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(EngineError);
    expect((err as EngineError).code).toBe("INVALID_STATE");
    expect((err as Error).message).toContain("reload mark was not written");
    await engine.dispose!({} as never).catch(() => {});
  });

  // A test can end as its page loads again. The next one starts with a reset.
  test("a page that comes by itself is marked in its turn, and is not the fresh one", async () => {
    const fake = startFakeBridge("page-comes-by-itself");
    const engine = tauri({
      bridgePort: fake.port,
      readyTimeoutMs: 5_000,
      mode: "attach",
      expectedTitle: "Sample App (e2e)",
      ready: "document.readyState === 'complete'",
    });
    await engine.init!(info);
    await engine.session!.restart!({} as never);
    await engine.dispose!({} as never).catch(() => {});
    expect(fake.state.marks).toBe(3);
    // One each 200 ms, and the page that came answers for 500 ms.
    expect(fake.state.probes).toBeGreaterThanOrEqual(3);
    expect(fake.state.wiped).toBe(0);
  });

  test("a reset clears what the page that comes by itself has saved", async () => {
    const fake = startFakeBridge("page-comes-by-itself");
    const engine = tauri({
      bridgePort: fake.port,
      readyTimeoutMs: 5_000,
      mode: "attach",
      expectedTitle: "Sample App (e2e)",
      ready: "document.readyState === 'complete'",
    });
    await engine.init!(info);
    await engine.session!.reset!({} as never);
    await engine.dispose!({} as never).catch(() => {});
    // The page that was marked is not always the one that loads again.
    expect(fake.state.wiped).toBeGreaterThanOrEqual(1);
  });

  test("with the mark written but no reload, restart times out as INVALID_STATE", async () => {
    const fake = startFakeBridge("mark-ok-never-fresh");
    const engine = tauri({
      bridgePort: fake.port,
      readyTimeoutMs: 1_500,
      mode: "attach",
      expectedTitle: "Sample App (e2e)",
      ready: "document.readyState === 'complete'",
    });
    await engine.init!(info);
    expect(await codeOf(engine.session!.restart!({} as never))).toBe("INVALID_STATE");
    await engine.dispose!({} as never).catch(() => {});
  });
});

describe("ready expression", () => {
  const failureWith = async (ready: string): Promise<EngineError | null> => {
    const fake = startFakeBridge("evaluates");
    const engine = tauri({
      bridgePort: fake.port,
      readyTimeoutMs: 600,
      mode: "attach",
      expectedTitle: "Sample App (e2e)",
      ready,
    });
    const failure = await engine.init!(info).then(() => null, (error) => error);
    await engine.dispose!({} as never);
    return failure;
  };

  // Mutations captured: dropping the inner parentheses (the comma), the
  // newline (the comment) or the Boolean (the truthy value).
  for (const [ready, code] of [
    ["true, false", "INVALID_STATE"],
    ["false, true", "RESOLVED"],
    ["true // up", "RESOLVED"],
    ["'up'", "RESOLVED"],
    ["0", "INVALID_STATE"],
  ] as const) {
    test(`${ready} -> ${code}`, async () => {
      expect((await failureWith(ready))?.code ?? "RESOLVED").toBe(code);
    });
  }

  test("one that never becomes true says for how long, with its last answer or its error", async () => {
    expect((await failureWith("false"))?.message).toBe(
      "tauri engine: ready expression never became true within 600ms (ready expression returned false)",
    );
    expect((await failureWith("missing.ready"))?.message).toMatch(
      /ready expression never became true within 600ms \(.*missing.*\)$/s,
    );
  });
});

describe("cancelling init", () => {
  // Mutation captured: a window wait that ignores the signal.
  test("while the window is missing reports CANCELLED promptly", async () => {
    const fake = startFakeBridge("never-window");
    const engine = tauri({
      bridgePort: fake.port,
      readyTimeoutMs: 4_000,
      mode: "attach",
      expectedTitle: "Sample App (e2e)",
      ready: "true",
    });
    const run = new AbortController();
    const done = codeOf(engine.init!({ signal: run.signal, log: () => {} } as never));
    while (fake.state.windowCalls < 2) await new Promise((r) => setTimeout(r, 5));
    const cancelledAt = performance.now();
    run.abort();
    expect(await done).toBe("CANCELLED");
    expect(performance.now() - cancelledAt).toBeLessThan(500);
  });
});
