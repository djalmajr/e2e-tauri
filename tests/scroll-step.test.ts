import { afterEach, expect, test } from "bun:test";
import { EngineError } from "e2e/engine";
import { tauri } from "../src/index.ts";
import { SCROLL_HEARD_SOURCE } from "../src/perform.ts";

/** A pointer action that scrolls, against a fake bridge: its wait and its end. */

type Server = ReturnType<typeof Bun.serve>;
let servers: Server[] = [];

afterEach(() => {
  for (const server of servers) server.stop(true);
  servers = [];
});

/**
 * An engine on a page that scrolls `scrolls` times before the target can be
 * touched. `onAsk` answers "did you hear of it?".
 */
async function pageThatScrolls(
  onAsk: (times: number) => boolean | "hidden" | "silence",
  { scrolls = 1, answersActions = true } = {},
) {
  const steps: string[] = [];
  let asked = 0;
  const server: Server = Bun.serve({
    // On every interface, another process could take 127.0.0.1 on this port.
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req, srv) =>
      srv.upgrade(req, { data: {} }) ? undefined : new Response("nope", { status: 404 }),
    websocket: {
      message(ws, raw) {
        const { id, command, args } = JSON.parse(String(raw));
        const reply = (value: unknown) => {
          const data = command === "execute_js" ? { json: JSON.stringify(value) } : value;
          ws.send(JSON.stringify({ id, success: true, data }));
        };
        const script: string = args?.script ?? "";
        if (command === "list_windows") {
          reply([{ label: "main", title: "Sample App (e2e)" }]);
        } else if (script.includes(SCROLL_HEARD_SOURCE)) {
          const heard = onAsk(++asked);
          if (heard === true) steps.push("heard");
          if (heard !== "silence") reply(heard);
        } else if (script.includes('"refId":"n1"')) {
          const acts = scrolls-- <= 0 || script.includes('"scrolled":true');
          steps.push(acts ? "acted" : "scrolled");
          if (!acts) reply({ ok: true, scrolled: true });
          else if (answersActions) reply({ ok: true });
        } else {
          reply(true);
        }
      },
    },
  });
  servers.push(server);
  const engine = tauri({
    mode: "attach",
    bridgePort: server.port!,
    expectedTitle: "Sample App (e2e)",
    ready: "true",
  });
  await engine.init!({ signal: new AbortController().signal, log: () => {} } as never);
  const hover = (timeoutMs: number, signal = new AbortController().signal) =>
    engine.perform!({ id: "n1", revision: "" }, { kind: "hover" }, { timeoutMs, signal } as never);
  return { steps, hover };
}

const failure = (work: Promise<unknown>) =>
  work.then(
    () => "no failure",
    (err: EngineError) => err.code,
  );

test("it acts once, after the page heard of the scroll", async () => {
  const { steps, hover } = await pageThatScrolls((times) => times === 3);
  await hover(5_000);
  expect(steps).toEqual(["scrolled", "heard", "acted"]);
});

test("without a scroll, it acts at once and only once", async () => {
  const { steps, hover } = await pageThatScrolls(() => false, { scrolls: 0 });
  await hover(5_000);
  expect(steps).toEqual(["acted"]);
});

test("it scrolls again when the page moved the target, but not forever", async () => {
  const twice = await pageThatScrolls(() => true, { scrolls: 2 });
  await twice.hover(5_000);
  expect(twice.steps).toEqual(["scrolled", "heard", "scrolled", "heard", "acted"]);

  const always = await pageThatScrolls(() => true, { scrolls: Infinity });
  await always.hover(5_000);
  expect(always.steps.filter((step) => step === "scrolled").length).toBe(3);
  expect(always.steps.at(-1)).toBe("acted");
});

test("the wait is taken from the time of the action", async () => {
  const { steps, hover } = await pageThatScrolls(() => "hidden", { answersActions: false });
  const started = performance.now();
  // Half a second of a hidden page, and the rest for an action without answer.
  expect(await failure(hover(1_500))).toBe("ACTION_MAY_HAVE_COMMITTED");
  expect(performance.now() - started).toBeLessThan(1_900);
  expect(steps).toEqual(["scrolled", "acted"]);
});

// Mutation captured: acting after half a second, before the scroll that closes a menu.
test("it waits for the frame of a page that shows, also when it is late", async () => {
  const started = performance.now();
  const { steps, hover } = await pageThatScrolls(() => performance.now() - started > 1_500);
  await hover(10_000);
  expect(steps).toEqual(["scrolled", "heard", "acted"]);
});

test("a page that draws no frame does not stop it", async () => {
  // Mutation captured: a hidden page that is waited for as one that shows.
  await Promise.all(([["hidden", 1_500], [false, 4_500]] as const).map(async ([answer, atMost]) => {
    const { steps, hover } = await pageThatScrolls(() => answer);
    const started = performance.now();
    await hover(10_000);
    expect(steps).toEqual(["scrolled", "acted"]);
    expect(performance.now() - started).toBeLessThan(atMost);
  }));
});

// Mutation captured: the whole wait for each scroll of a page that draws nothing.
test("a page that drew nothing in the whole of a wait does not get another one", async () => {
  const { steps, hover } = await pageThatScrolls(() => false, { scrolls: Infinity });
  const started = performance.now();
  await hover(20_000);
  expect(steps).toEqual(["scrolled", "scrolled", "scrolled", "acted"]);
  // 3 s, then half a second for each of the other two.
  expect(performance.now() - started).toBeGreaterThan(3_900);
  expect(performance.now() - started).toBeLessThan(5_500);
}, 15_000);

// Mutation captured: a short wait after one that ended because the page was hidden,
// and after one in which the page drew again.
test("a page that shows, or draws, again gets the whole wait again", async () => {
  const answers: ((times: number) => boolean | "hidden")[][] = [
    [() => "hidden"],
    [(times) => times === 1 && "hidden"],
    [() => false, () => true],
  ];
  await Promise.all(answers.map(async (before) => {
    let from = Infinity;
    const { steps, hover } = await pageThatScrolls((times) => {
      const scroll = steps.filter((step) => step === "scrolled").length;
      if (scroll <= before.length) return before[scroll - 1]!(times);
      // Later than the short wait lasts.
      from = Math.min(from, performance.now());
      return performance.now() - from > 900;
    }, { scrolls: before.length + 1 });
    await hover(10_000);
    expect(steps.slice(-3)).toEqual(["scrolled", "heard", "acted"]);
  }));
}, 10_000);

// Mutation captured: keeping the short time of a hidden page once it shows.
test("a page that shows again gets the time of one that shows", async () => {
  const started = performance.now();
  const since = () => performance.now() - started;
  const { steps, hover } = await pageThatScrolls(() => since() > 1_500 || (since() < 300 && "hidden"));
  await hover(10_000);
  expect(steps).toEqual(["scrolled", "heard", "acted"]);
});

// Mutation captured: counting from when the action began, and not from when it hid.
test("a page that hides later still gets its time", async () => {
  const started = performance.now();
  const since = () => performance.now() - started;
  const { steps, hover } = await pageThatScrolls(() => since() > 1_100 || (since() > 800 && "hidden"));
  await hover(10_000);
  expect(steps).toEqual(["scrolled", "heard", "acted"]);
});

test("it does not act once its time is up", async () => {
  const { steps, hover } = await pageThatScrolls(() => false);
  expect(await failure(hover(200))).toBe("OPERATION_TIMEOUT");
  expect(steps).toEqual(["scrolled"]);
});

test("a page that stops answering ends it on time", async () => {
  const { steps, hover } = await pageThatScrolls(() => "silence");
  const started = performance.now();
  expect(await failure(hover(300))).toBe("OPERATION_TIMEOUT");
  expect(performance.now() - started).toBeLessThan(1_500);
  expect(steps).toEqual(["scrolled"]);
});

test("cancelling the wait ends it without acting", async () => {
  const run = new AbortController();
  const { steps, hover } = await pageThatScrolls((times) => {
    if (times === 2) run.abort();
    return times >= 2 ? "silence" : false;
  });
  expect(await failure(hover(10_000, run.signal))).toBe("CANCELLED");
  expect(steps).toEqual(["scrolled"]);
});

test("cancelled as the page answers, it does not act", async () => {
  const run = new AbortController();
  const { steps, hover } = await pageThatScrolls(() => {
    run.abort();
    return true;
  });
  expect(await failure(hover(10_000, run.signal))).toBe("CANCELLED");
  expect(steps).toEqual(["scrolled", "heard"]);
});
