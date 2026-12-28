import { afterEach, describe, expect, test } from "bun:test";
import { setTimeout as sleep } from "node:timers/promises";
import { EngineError } from "e2e/engine";
import { tauri, type TauriAfterReadyContext } from "../src/index.ts";

/** `afterReady` against a fake bridge that records what reaches the page. */

let server: ReturnType<typeof Bun.serve> | null = null;

/** The script as the engine wrote it, inside what the client adds. */
const ownScript = (sent: string) =>
  /\}\)\((?:async )?\(\) => \{ (?:return \(([^]*)\n\); |([^]*)\n)\}, "[-\w]+"\); \}\)\(\)$/.exec(sent)?.slice(1).find((text) => text !== undefined) ?? sent;

const FIRST_ADDRESS = "app://localhost/first?a='1'#/notes";

function startFakeBridge(firstAddress = FIRST_ADDRESS): {
  port: number;
  events: string[];
  scripts: string[];
  /** Reads sent while true get no answer. */
  silence: { on: boolean };
  /** How many questions about the windows get no answer after the first. */
  busy: { questions: number };
  /** Where the page is; loading the first address brings it back. */
  site: { current: string };
  /** Where the next reloads bring it instead. */
  otherSites: string[];
  /** Where the pages of the next reloads are opened, instead of at the first address. */
  elsewhere: string[];
  /** The window each script was sent to. */
  labels: Set<string | undefined>;
} {
  const events: string[] = [];
  const scripts: string[] = [];
  const labels = new Set<string | undefined>();
  const silence = { on: false };
  const busy = { questions: 0 };
  let greeted = false;
  const site = { current: "app://localhost" };
  const otherSites: string[] = [];
  const elsewhere: string[] = [];
  let openedAt = firstAddress;
  let pageMark: string | null = null;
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
          args?: { script?: string; windowLabel?: string };
        };
        const script = ownScript(msg.args?.script ?? "");
        if (msg.command !== "list_windows") {
          scripts.push(script);
          labels.add(msg.args?.windowLabel);
        }
        if (silence.on) return;
        const reply = (data: unknown) =>
          ws.send(
            JSON.stringify({
              id: msg.id,
              success: true,
              data: msg.command === "execute_js" ? { json: JSON.stringify(data) } : data,
            }),
          );
        if (msg.command === "list_windows") {
          if (greeted && busy.questions-- > 0) return;
          greeted = true;
          reply([
            { label: "main", title: "Sample App (e2e)" },
            { label: "settings", title: "Sample App (e2e)" },
          ]);
          return;
        }
        if (script === "openWorkspace()") {
          events.push("open");
          reply("opened");
          return;
        }
        if (script === "boom()") {
          ws.send(JSON.stringify({ id: msg.id, success: true, data: { failed: "no such folder" } }));
          return;
        }
        const reloads = script.includes("location.reload");
        if (script.includes("localStorage.clear()") && !reloads && site.current === "app://localhost") events.push("clear");
        const mark = /__e2eTauriPageMark = "([^"]+)"/.exec(script);
        if (mark) {
          pageMark = mark[1] ?? null;
          if (!reloads) {
            reply(site.current);
            return;
          }
        }
        if (script.includes("getEntriesByType")) {
          reply(openedAt);
          return;
        }
        if (script === "location.protocol + '//' + location.host") {
          reply(site.current);
          return;
        }
        if (reloads) {
          events.push("reload");
          pageMark = null;
          site.current = otherSites.shift() ?? "app://localhost";
          openedAt = elsewhere.shift() ?? firstAddress;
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
  return { port: server.port as number, events, scripts, silence, busy, site, otherSites, elsewhere, labels };
}

afterEach(() => {
  server?.stop(true);
  server = null;
});

const engineWith = (
  port: number,
  afterReady?: (page: TauriAfterReadyContext) => Promise<void>,
  extra: { readyTimeoutMs?: number; resetOnStart?: boolean; windowLabel?: string } = {},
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

  // Mutation captured: failing at the first question without an answer.
  test("waits for an app that is still opening its window", async () => {
    const fake = startFakeBridge();
    fake.busy.questions = 1;
    const engine = engineWith(fake.port, open);
    await engine.init!(info());
    expect(fake.events).toEqual(["open"]);
    await engine.dispose!({} as never);
  });

  // Mutation captured: asking for ever.
  test("an app that never opens its window fails within readyTimeoutMs", async () => {
    const fake = startFakeBridge();
    fake.busy.questions = Infinity;
    const engine = engineWith(fake.port, open, { readyTimeoutMs: 600 });
    const started = Date.now();
    const error = await Promise.resolve(engine.init!(info())).then(() => null, (err: EngineError) => err);
    expect(error?.code).toBe("INVALID_STATE");
    expect(error?.message).toContain("did not say which windows it has within 600ms");
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(fake.events).toEqual([]);
  });

  // Mutation captured: leaving `windowLabel` out of the connection.
  test("start, restart and reset act on the window of `windowLabel`", async () => {
    const fake = startFakeBridge();
    const engine = engineWith(fake.port, open, { resetOnStart: true, windowLabel: "settings" });
    await engine.init!(info());
    await engine.session!.restart!({} as never);
    await engine.session!.reset!({} as never);
    await engine.dispose!({} as never);
    expect([...fake.labels]).toEqual(["settings"]);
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

  const timedOut = async (hook: (page: TauriAfterReadyContext) => Promise<void>) => {
    const started = performance.now();
    const engine = engineWith(startFakeBridge().port, hook, { readyTimeoutMs: 300 });
    const err = (await engine.init!(info()).catch((e: unknown) => e)) as EngineError;
    expect(err.code).toBe("INVALID_STATE");
    return { err, elapsed: performance.now() - started };
  };
  const untilAborted = ({ signal }: TauriAfterReadyContext) =>
    sleep(10_000, undefined, { signal });

  // Mutation captured: not waiting for the hook once it is aborted.
  test("a hook past its deadline says what it was waiting for", async () => {
    const reason = new Error("status was still: No workspace open");
    const { err } = await timedOut((page) =>
      untilAborted(page).catch(() => {
        throw reason;
      }),
    );
    expect(err.message).toBe(
      "tauri engine: afterReady failed: did not finish within 300ms: status was still: No workspace open",
    );
    expect(err.cause).toBe(reason);
  });

  // Mutation captured: adding whatever the hook ends with.
  for (const [name, hook] of [
    ["only its abort", untilAborted],
    ["the abort of a page call", (page) => untilAborted(page).catch(async () => void (await page.evalJs("1")))],
    ["nothing", (page) => untilAborted(page).catch(() => {})],
    ["null", (page) => untilAborted(page).catch(() => Promise.reject(null))],
  ] as Array<[string, (page: TauriAfterReadyContext) => Promise<void>]>) {
    test(`a hook past its deadline that ends with ${name} adds nothing`, async () => {
      const { err } = await timedOut(hook);
      expect(err.message).toBe("tauri engine: afterReady failed: did not finish within 300ms");
    });
  }

  // Mutation captured: waiting for the hook without a limit.
  test("a hook that ignores the deadline does not delay the failure", async () => {
    const { err, elapsed } = await timedOut(() => new Promise<void>(() => {}));
    expect(err.message).toEndWith("within 300ms");
    expect(elapsed).toBeLessThan(1_500);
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

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const operation = (signal: AbortSignal, timeoutMs = 10_000) =>
  ({ signal, timeoutMs }) as never;

/** An engine past `init` whose next hook run is `hook`. */
async function readyEngine(
  fake: { port: number },
  hook: (page: TauriAfterReadyContext) => Promise<void>,
  extra: { readyTimeoutMs?: number } = {},
) {
  let armed = false;
  const engine = engineWith(
    fake.port,
    async (page) => {
      if (armed) await hook(page);
    },
    extra,
  );
  await engine.init!(info());
  armed = true;
  return engine;
}

describe("the address of restart and reset", () => {
  /** What the page is told to do, from `href`. */
  const reopened = (scripts: string[], href: string, refused = false) => {
    const script = scripts.findLast((text) => text.includes("location.reload"))!;
    expect(script).toMatch(/^\(\(\) => \{.*\}\)\(\)$/s);
    const calls: unknown[] = [];
    new Function("window", "addEventListener", "history", "location", script)(
      {},
      () => {},
      {
        replaceState: (...args: unknown[]) => {
          if (refused) throw new Error("SecurityError");
          calls.push(["replaceState", ...args]);
        },
      },
      {
        href,
        reload: () => calls.push(["reload"]),
        replace: (address: string) => calls.push(["replace", address]),
      },
    );
    return calls;
  };

  // Mutation captured: a reload where the app is.
  for (const kind of ["restart", "reset"] as const) {
    test(`${kind} opens the page where it was opened first`, async () => {
      const { port, scripts } = startFakeBridge();
      const engine = engineWith(port, undefined);
      await engine.init!(info());
      await engine.session![kind]!({} as never);
      expect(reopened(scripts, "app://localhost/other")).toEqual([
        ["replaceState", null, "", FIRST_ADDRESS],
        ["reload"],
      ]);
      expect(reopened(scripts, "https://example.com/", true)).toEqual([["replace", FIRST_ADDRESS]]);
      // Only the part after the # differs: replace alone would load nothing.
      expect(reopened(scripts, "app://localhost/first?a='1'#/other", true)).toEqual([
        ["replace", FIRST_ADDRESS],
        ["reload"],
      ]);
    });
  }

  // Mutation captured: a reload that cancels the load of the first address.
  test("a first address without a # is loaded by going to it", async () => {
    const { port, scripts } = startFakeBridge("app://localhost/");
    const engine = engineWith(port, undefined);
    await engine.init!(info());
    await engine.session!.restart!({} as never);
    expect(reopened(scripts, "app://localhost/#/other", true)).toEqual([
      ["replace", "app://localhost/"],
    ]);
  });

  // Mutation captured: asking for the address after the first reload.
  test("resetOnStart does not change the first address", async () => {
    const { port, scripts, elsewhere } = startFakeBridge();
    elsewhere.push(...Array(4).fill("app://localhost/later"));
    const engine = engineWith(port, undefined, { resetOnStart: true });
    await engine.init!(info());
    await engine.session!.restart!({} as never);
    expect(reopened(scripts, "app://localhost/other")[0]).toEqual([
      "replaceState",
      null,
      "",
      FIRST_ADDRESS,
    ]);
  });

  // Mutations captured: taking the page that went elsewhere, and asking for ever.
  test("a page that is opened elsewhere is asked once more", async () => {
    const { port, events, elsewhere } = startFakeBridge();
    const engine = engineWith(port, open);
    await engine.init!(info());
    events.length = 0;
    await engine.session!.reset!({} as never);
    expect(events).toEqual(["clear", "reload", "open"]);
    for (const times of [1, 3]) {
      events.length = 0;
      elsewhere.push(...Array(times).fill("app://localhost/later"));
      await engine.session!.reset!({} as never);
      expect(events).toEqual(["clear", "reload", "clear", "reload", "open"]);
    }
  });

  // Mutation captured: clearing the storage of the site the page is at.
  test("reset from another site goes back before it clears the storage", async () => {
    const { port, events, site } = startFakeBridge();
    const engine = engineWith(port, open);
    await engine.init!(info());
    site.current = "https://example.com";
    await engine.session!.reset!({} as never);
    expect(events).toEqual(["open", "reload", "clear", "reload", "open"]);
  });

  // Mutations captured: taking the storage for cleared, and asking for ever.
  test("one that goes there again is cleared the next time, up to the third", async () => {
    const { port, events, site, otherSites, elsewhere } = startFakeBridge();
    const engine = engineWith(port, open);
    await engine.init!(info());
    events.length = 0;
    site.current = "https://example.com";
    otherSites.push("https://example.com");
    await engine.session!.reset!({} as never);
    expect(events).toEqual(["reload", "reload", "clear", "reload", "open"]);
    events.length = 0;
    site.current = "https://example.com";
    otherSites.push(...Array(9).fill("https://example.com"));
    elsewhere.push(...Array(9).fill("https://example.com/"));
    await engine.session!.reset!({} as never);
    // The last one is for the address.
    expect(events).toEqual(["reload", "reload", "reload", "reload", "open"]);
  });
});

describe("the storage a reset clears", () => {
  const LAST_EVENTS = ["beforeunload", "pagehide", "visibilitychange", "unload"];

  /** A page that saves its state all the time, and once more on `event`. */
  const savingPage = (event: string, protocol = "app:", host = "localhost") => {
    const page = new EventTarget();
    const storages = [new Map<string, string>(), new Map<string, string>()] as const;
    const save = () => storages.forEach((storage) => storage.set("tab", "old"));
    save();
    page.addEventListener(event, save);
    return {
      stored: () => storages.flatMap((storage) => [...storage.values()]),
      save,
      run: (script: string) =>
        new Function(
          "window", "history", "location", "localStorage", "sessionStorage", "addEventListener",
          script,
        )(
          page,
          { replaceState: () => {} },
          { href: `${protocol}//${host}/`, protocol, host, reload: () => {} },
          ...storages,
          page.addEventListener.bind(page),
        ),
      leave: (last = LAST_EVENTS) => {
        for (const type of last) page.dispatchEvent(new Event(type));
      },
    };
  };

  /** What `restart` or `reset` runs in the page until the next one arrives. */
  const scriptsOf = async (...kinds: Array<"restart" | "reset">) => {
    const { port, scripts } = startFakeBridge();
    const engine = engineWith(port, undefined);
    await engine.init!(info());
    const before = scripts.length;
    for (const kind of kinds) await engine.session![kind]!({} as never);
    return scripts.slice(before);
  };

  const storedAfter = async (kind: "restart" | "reset", event: string, last = LAST_EVENTS) => {
    const page = savingPage(event);
    for (const script of await scriptsOf(kind)) {
      page.run(script);
      page.save(); // The page goes on, also after it asked for the next one.
    }
    page.leave(last);
    return page.stored();
  };

  // Mutation captured: clearing only before the reload, or dropping one event.
  for (const event of LAST_EVENTS) {
    test(`reset clears what the old page saves on ${event}`, async () => {
      expect(await storedAfter("reset", event)).toEqual([]);
    });
  }

  // Chromium is retiring `unload`, so the events before it have to be enough.
  for (const count of [2, 3]) {
    const last = LAST_EVENTS.slice(0, count);
    test(`reset clears it when the page ends with ${last.at(-1)}`, async () => {
      expect(await storedAfter("reset", last.at(-1)!, last)).toEqual([]);
    });
  }

  // Mutation captured: clearing whatever page comes, as one to sign in.
  test("reset keeps what a page of another site saved", async () => {
    const page = savingPage("pagehide", "https:", "example.com");
    for (const script of await scriptsOf("reset")) page.run(script);
    page.leave();
    expect(page.stored()).toEqual(["old", "old"]);
  });

  // Mutation captured: clearing on restart too.
  test("restart keeps it", async () => {
    expect(await storedAfter("restart", "pagehide")).toEqual(["old", "old"]);
  });

  // Mutation captured: a wipe that outlives a reset whose reload failed.
  test("restart keeps it after a reset that loaded nothing", async () => {
    const page = savingPage("pagehide");
    for (const script of await scriptsOf("reset", "restart")) page.run(script);
    page.save();
    page.leave();
    expect(page.stored()).toEqual(["old", "old"]);
  });

  // Mutation captured: wiping only in the reload, whose answer nobody checks.
  test("the storage is clear before the mark is read back", async () => {
    const page = savingPage("pagehide");
    const scripts = await scriptsOf("reset");
    const readBack = scripts.indexOf("window.__e2eTauriPageMark || null");
    expect(readBack).toBeGreaterThan(0);
    for (const script of scripts.slice(0, readBack)) page.run(script);
    expect(page.stored()).toEqual([]);
  });
});

// Mutation captured: not looking at the run's signal after the last words.
test("cancelling the run while a late hook has its last words reports CANCELLED", async () => {
  const run = new AbortController();
  const engine = engineWith(
    startFakeBridge().port,
    async ({ signal }) => {
      await sleep(10_000, undefined, { signal }).catch(() => {});
      run.abort();
      throw new Error("too late");
    },
    { readyTimeoutMs: 300 },
  );
  const err = await engine.init!(info(run.signal)).catch((e: unknown) => e);
  expect((err as EngineError).code).toBe("CANCELLED");
});

describe("cancellation and budget of restart and reset", () => {
  // Mutation captured: a second load without the time limit of the operation.
  test("a second load, of a page opened elsewhere, ends with the operation", async () => {
    const fake = startFakeBridge();
    const engine = await readyEngine(fake, async () => {});
    fake.elsewhere.push("app://localhost/later");
    const startedAt = performance.now();
    let ended = false;
    const done = engine.session!.reset!(operation(new AbortController().signal, 1_500))
      .catch((e: unknown) => e)
      .finally(() => (ended = true));
    while (!ended && fake.events.filter((event) => event === "reload").length < 2) await pause(5);
    fake.silence.on = true;
    expect(((await done) as EngineError).code).toBe("INVALID_STATE");
    expect(performance.now() - startedAt).toBeLessThan(2_500);
  });

  for (const kind of ["restart", "reset"] as const) {
    // Mutation captured: not passing the operation's signal to the hook.
    test(`cancelling ${kind} during afterReady is CANCELLED and stops the page calls`, async () => {
      const fake = startFakeBridge();
      const entered = Promise.withResolvers<void>();
      const engine = await readyEngine(fake, async (page) => {
        for (;;) {
          await page.evalJs("poll()");
          entered.resolve();
          await pause(20);
        }
      });
      const run = new AbortController();
      const done = engine.session![kind]!(operation(run.signal)).catch((e: unknown) => e);
      await entered.promise;
      const cancelledAt = performance.now();
      run.abort();
      const err = await done;
      expect(performance.now() - cancelledAt).toBeLessThan(500);
      expect((err as EngineError).code).toBe("CANCELLED");
      await pause(50); // A call sent before the abort may still be arriving.
      const calls = fake.scripts.length;
      await pause(200);
      expect(fake.scripts.length).toBe(calls);
      await engine.dispose!({} as never);
    });

    // Mutation captured: not passing the signal to the reload.
    test(`cancelling ${kind} during the reload is CANCELLED and stops the page calls`, async () => {
      const fake = startFakeBridge();
      let hookRuns = 0;
      const engine = await readyEngine(fake, async () => {
        hookRuns += 1;
      });
      fake.silence.on = true;
      const run = new AbortController();
      const done = engine.session![kind]!(operation(run.signal)).catch((e: unknown) => e);
      await pause(50);
      const calls = fake.scripts.length;
      const cancelledAt = performance.now();
      run.abort();
      const err = await done;
      expect(performance.now() - cancelledAt).toBeLessThan(500);
      expect((err as EngineError).code).toBe("CANCELLED");
      await pause(300);
      expect(fake.scripts.length).toBe(calls);
      expect(hookRuns).toBe(0);
      await engine.dispose!({} as never);
    });

    // Mutation captured: ignoring the operation's timeoutMs in the hook.
    test(`${kind} bounds afterReady by what is left of the operation`, async () => {
      const fake = startFakeBridge();
      const engine = await readyEngine(fake, () => new Promise<void>(() => {}));
      const started = performance.now();
      const err = await engine.session![kind]!(
        operation(new AbortController().signal, 700),
      ).catch((e: unknown) => e);
      expect(performance.now() - started).toBeLessThan(1_500);
      expect((err as EngineError).code).toBe("INVALID_STATE");
      expect((err as Error).message).toContain("did not finish within");
      await engine.dispose!({} as never);
    });

    // Mutation captured: ignoring the operation's timeoutMs in the reload.
    test(`${kind} bounds the reload by the operation's budget`, async () => {
      const fake = startFakeBridge();
      const engine = await readyEngine(fake, async () => {});
      fake.silence.on = true;
      const started = performance.now();
      const err = await engine.session![kind]!(
        operation(new AbortController().signal, 300),
      ).catch((e: unknown) => e);
      expect(performance.now() - started).toBeLessThan(1_000);
      expect((err as EngineError).code).toBe("INVALID_STATE");
      await engine.dispose!({} as never);
    });
  }

  // Mutation captured: not passing the run's signal to the resetOnStart reload.
  test("cancelling init during the resetOnStart reload is CANCELLED", async () => {
    const fake = startFakeBridge();
    const engine = engineWith(fake.port, undefined, { resetOnStart: true });
    const run = new AbortController();
    const done = engine.init!(info(run.signal)).catch((e: unknown) => e);
    while (!fake.events.includes("reload")) await pause(5);
    fake.silence.on = true;
    const cancelledAt = performance.now();
    run.abort();
    expect(((await done) as EngineError).code).toBe("CANCELLED");
    expect(performance.now() - cancelledAt).toBeLessThan(500);
  });
});

describe("afterReady leaves nothing behind", () => {
  // Mutation captured: running the hook although the operation is cancelled.
  test("a signal aborted as the page gets ready keeps the hook from running", async () => {
    const fake = startFakeBridge();
    let runs = 0;
    const engine = await readyEngine(fake, async () => {
      runs += 1;
    });
    // Abort between the answer that proves the fresh page and the hook.
    const run = new AbortController();
    const remove = run.signal.removeEventListener.bind(run.signal);
    run.signal.removeEventListener = ((type: string, fn: () => void) => {
      remove(type, fn);
      if (fake.scripts.at(-1)?.includes("mark: window.__e2eTauriPageMark")) run.abort();
    }) as never;
    const err = await engine.session!.restart!(operation(run.signal)).catch(
      (e: unknown) => e,
    );
    expect(run.signal.aborted).toBe(true);
    expect((err as EngineError).code).toBe("CANCELLED");
    expect(runs).toBe(0);
    await engine.dispose!({} as never);
  });

  // Mutation captured: removing the abort check in invoke.
  test("invoke is refused after the deadline", async () => {
    const fake = startFakeBridge();
    let late: Promise<unknown> = Promise.resolve();
    const engine = engineWith(
      fake.port,
      (page) =>
        new Promise<void>(() => {
          page.signal.addEventListener("abort", () => {
            late = page.invoke("open_workspace").catch((e: unknown) => e);
          });
        }),
      { readyTimeoutMs: 300 },
    );
    await engine.init!(info()).catch(() => {});
    expect(((await late) as Error).message).toContain("did not finish within");
    expect(fake.scripts.join("\n")).not.toContain("open_workspace");
  });

  // Mutation captured: removing the clearTimeout, or the listener removal.
  test("a finished hook leaves no timer and no listener on the run's signal", async () => {
    const fake = startFakeBridge();
    let hookSignal: AbortSignal | null = null;
    const engine = engineWith(
      fake.port,
      async (page) => {
        hookSignal = page.signal;
      },
      { readyTimeoutMs: 400 },
    );
    const run = new AbortController();
    const live = new Set<unknown>();
    const add = run.signal.addEventListener.bind(run.signal);
    const remove = run.signal.removeEventListener.bind(run.signal);
    let added = 0;
    run.signal.addEventListener = ((type: string, fn: () => void, opts?: object) => {
      added += 1;
      live.add(fn);
      add(type, fn, opts);
    }) as never;
    run.signal.removeEventListener = ((type: string, fn: () => void) => {
      live.delete(fn);
      remove(type, fn);
    }) as never;
    await engine.init!(info(run.signal));
    expect(added).toBeGreaterThan(0);
    expect(live.size).toBe(0);
    await pause(500);
    expect((hookSignal as AbortSignal | null)?.aborted).toBe(false);
    await engine.dispose!({} as never);
  });
});
