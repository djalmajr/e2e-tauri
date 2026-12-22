import { afterEach, describe, expect, test } from "bun:test";
import { EngineError } from "e2e/engine";
import { tauri, type TauriAfterReadyContext } from "../src/index.ts";

/** `afterReady` against a fake bridge that records what reaches the page. */

let server: ReturnType<typeof Bun.serve> | null = null;

function startFakeBridge(): { port: number; events: string[] } {
  const events: string[] = [];
  let pageMark: string | null = null;
  server = Bun.serve({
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
        const script = msg.args?.script ?? "";
        const reply = (data: unknown) =>
          ws.send(JSON.stringify({ id: msg.id, success: true, data }));
        if (msg.command === "list_windows") {
          reply([{ label: "main", title: "Sample App (e2e)" }]);
          return;
        }
        if (script === "openWorkspace()") {
          events.push("open");
          reply("opened");
          return;
        }
        if (script === "boom()") {
          reply({ __mcp_error__: "no such folder" });
          return;
        }
        if (script.includes("localStorage.clear()")) events.push("clear");
        const mark = /__e2eTauriPageMark = "([^"]+)"/.exec(script);
        if (mark) {
          pageMark = mark[1] ?? null;
          reply("marked");
          return;
        }
        if (script.includes("location.reload")) {
          events.push("reload");
          pageMark = null;
          reply("reloading");
          return;
        }
        if (script.includes("mark: window.__e2eTauriPageMark")) {
          reply({ ready: true, mark: pageMark });
          return;
        }
        if (script.includes("window.__e2eTauriPageMark || null")) {
          reply(pageMark);
          return;
        }
        reply(true);
      },
    },
  });
  return { port: server.port as number, events };
}

afterEach(() => {
  server?.stop(true);
  server = null;
});

const engineWith = (
  port: number,
  afterReady?: (page: TauriAfterReadyContext) => Promise<void>,
  extra: { readyTimeoutMs?: number; resetOnStart?: boolean } = {},
) =>
  tauri({
    mode: "attach",
    bridgePort: port,
    readyTimeoutMs: 5_000,
    expectedTitle: "Sample App (e2e)",
    ready: "true",
    ...(afterReady !== undefined ? { afterReady } : {}),
    ...extra,
  });

const info = (signal = new AbortController().signal) =>
  ({ signal, log: () => {} }) as never;

const open = async (page: TauriAfterReadyContext) => {
  expect(await page.evalJs("openWorkspace()")).toBe("opened");
};

describe("afterReady", () => {
  // Mutation captured: dropping the call from init, restart or reset.
  test("runs once on init and again after each restart and reset reload", async () => {
    const fake = startFakeBridge();
    const engine = engineWith(fake.port, open);
    await engine.init!(info());
    expect(fake.events).toEqual(["open"]);
    await engine.session!.restart!({} as never);
    expect(fake.events).toEqual(["open", "reload", "open"]);
    await engine.session!.reset!({} as never);
    expect(fake.events).toEqual(["open", "reload", "open", "clear", "reload", "open"]);
    await engine.dispose!({} as never);
  });

  // Mutation captured: running the hook before the resetOnStart reload.
  test("runs after resetOnStart wiped the storage, not before", async () => {
    const fake = startFakeBridge();
    const engine = engineWith(fake.port, open, { resetOnStart: true });
    await engine.init!(info());
    expect(fake.events).toEqual(["clear", "reload", "open"]);
    await engine.dispose!({} as never);
  });

  // Mutation captured: swallowing the rejection, or keeping the client.
  test("a page error fails init with INVALID_STATE and leaves no client", async () => {
    const fake = startFakeBridge();
    const engine = engineWith(fake.port, async (page) => {
      await page.evalJs("boom()");
    });
    const err = await engine.init!(info()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EngineError);
    expect((err as EngineError).code).toBe("INVALID_STATE");
    expect((err as Error).message).toContain("no such folder");
    const read = await engine.observe!({ timeoutMs: 1_000 } as never).catch((e: unknown) => e);
    expect((read as EngineError).code).toBe("INVALID_STATE");
  });

  // Mutation captured: removing the deadline, or the abort check in evalJs.
  test("a hook past its deadline fails and can no longer reach the page", async () => {
    const fake = startFakeBridge();
    let late: Promise<unknown> = Promise.resolve();
    const engine = engineWith(
      fake.port,
      (page) =>
        new Promise<void>(() => {
          page.signal.addEventListener("abort", () => {
            late = page.evalJs("openWorkspace()").catch((e: unknown) => e);
          });
        }),
      { readyTimeoutMs: 300 },
    );
    const err = await engine.init!(info()).catch((e: unknown) => e);
    expect((err as EngineError).code).toBe("INVALID_STATE");
    expect((err as Error).message).toContain("did not finish within 300ms");
    expect(await late).toBeInstanceOf(Error);
    expect(fake.events).toEqual([]);
  });

  // Mutation captured: reporting a cancelled run as INVALID_STATE.
  test("cancelling the run while the hook waits reports CANCELLED", async () => {
    const fake = startFakeBridge();
    const run = new AbortController();
    const engine = engineWith(fake.port, () => {
      run.abort();
      return new Promise<void>(() => {});
    });
    const err = await engine.init!(info(run.signal)).catch((e: unknown) => e);
    expect((err as EngineError).code).toBe("CANCELLED");
  });
});
