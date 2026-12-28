/**
 * Answers lost, late or silent, and pages that load again, in orders nobody
 * wrote: a script runs once, and gives its own value or an error that does not
 * hide that it may have run. The sockets are real, and so is the time they
 * take: a failure may need more than one replay to show again.
 *
 * A `run` does not wait, so the rest comes while it is on its way.
 */
import http from "node:http";
import { type AddressInfo, createServer, type Socket } from "node:net";
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { BridgeTimeoutError } from "../src/bridge.ts";
import { WebDriverClient } from "../src/webdriver.ts";

type Fault =
  /** The connection drops before the page hears of the request. */
  | "unheard"
  /** It drops once the page has answered. */
  | "unanswered"
  /** It stays open, and no answer comes. */
  | "silent"
  /** The page runs the script, and the plugin says that the time is over. */
  | "busy"
  /** On macOS, WebKit can lose the answer: then the plugin runs the script again. */
  | "twice";
/** A request that waits as the page loads again, on Linux, on macOS and on Windows. */
type Waiting = "fails" | "is-asked-again" | "times-out";
type Act =
  /** `after`: when the script has its value, if ever. */
  | { op: "run"; after: number | null; limit: number }
  | { op: "fault"; next: Fault; times: number }
  | { op: "late"; ms: number }
  | { op: "load"; waiting: Waiting }
  | { op: "wait"; ms: number }
  | { op: "close" }
  | { op: "end" };
interface Outcome {
  id: string;
  limit: number;
  ms: number;
  value?: unknown;
  error?: Error;
}
type Answer = { status: number; body: unknown } | "drop" | "silence";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** Until the plugin runs a script again. It is 750 ms there, longer than most of the limits here. */
const LOST_MS = 50;
/** How long after its limit a script can settle. */
const SLACK_MS = 2_000;

class Page {
  readonly #window: Record<string, unknown>;
  leave!: (waiting: Waiting) => void;
  readonly #left = new Promise<Waiting>((resolve) => (this.leave = resolve));

  constructor(ran: (id: string) => void) {
    this.#window = { ran };
  }

  /** What the script gives, unless the page goes away first. */
  ask(script: string): Promise<{ value: unknown } | Waiting> {
    const answer = new Promise<{ value: unknown }>((done) =>
      new Function("window", "done", `(function () { ${script} }).apply(null, [done]);`)(this.#window, done),
    );
    return Promise.race([answer, this.#left]);
  }
}

class App {
  /** How many times each script ran, whatever became of its page. */
  readonly ran = new Map<string, number>();
  readonly settled: Outcome[] = [];
  readonly #onTheirWay = new Set<Promise<void>>();
  /** Requests that the client made once it was closed. One from before can still arrive. */
  afterClose = 0;
  ended = false;
  client!: WebDriverClient;
  fault: { next: Fault; times: number } | null = null;
  lateMs = 0;
  #page = this.#newPage();
  readonly #server = createServer((socket) => this.#hear(socket));
  readonly #request = http.request;

  static async open(): Promise<App> {
    const app = new App();
    await new Promise<void>((resolve) => app.#server.listen(0, "127.0.0.1", resolve));
    http.request = ((...args: Parameters<typeof http.request>) => {
      if (app.client?.closed) app.afterClose++;
      return app.#request(...args);
    }) as typeof http.request;
    app.client = await WebDriverClient.connect("127.0.0.1", (app.#server.address() as AddressInfo).port, 2_000);
    return app;
  }

  #newPage(): Page {
    return new Page((id) => this.ran.set(id, (this.ran.get(id) ?? 0) + 1));
  }

  load(waiting: Waiting): void {
    const before = this.#page;
    this.#page = this.#newPage();
    before.leave(waiting);
  }

  #hear(socket: Socket): void {
    let text = "";
    socket.on("error", () => {});
    socket.on("data", async (part) => {
      text += part;
      const [head, body] = text.split("\r\n\r\n");
      if (body === undefined || body.length < Number(/content-length: (\d+)/i.exec(head!)?.[1] ?? 0)) return;
      const answer = head!.startsWith("GET /status")
        ? { status: 200, body: { value: { ready: true } } }
        : await this.#eval(JSON.parse(body));
      if (answer === "silence") return;
      if (answer === "drop") return void socket.destroy();
      const json = JSON.stringify(answer.body);
      socket.end(`HTTP/1.1 ${answer.status} -\r\ncontent-length: ${json.length}\r\nconnection: close\r\n\r\n${json}`);
    });
  }

  async #eval({ script, timeout_ms }: { script: string; timeout_ms: number }): Promise<Answer> {
    const fault = this.fault?.next;
    if (this.fault !== null && --this.fault.times === 0) this.fault = null;
    if (fault === "unheard") return "drop";
    const timedOut = sleep(timeout_ms).then(() => ({
      status: 500,
      body: { error: "script timeout: Script execution timed out" },
    }));
    const page = this.#page;
    let answer = Promise.race([this.#ask(script), timedOut]);
    if (fault === "silent") return "silence";
    if (fault === "busy") return timedOut;
    if (fault === "twice") {
      await answer;
      await sleep(LOST_MS);
      // A page that went away had given its answer before.
      if (page === this.#page) answer = Promise.race([this.#ask(script), timedOut]);
    }
    await answer;
    if (fault === "unanswered") return "drop";
    const late = this.lateMs;
    this.lateMs = 0;
    await sleep(late);
    return answer;
  }

  async #ask(script: string): Promise<Answer> {
    const said = await this.#page.ask(script);
    if (typeof said === "object") return { status: 200, body: { value: said.value } };
    if (said === "fails") return { status: 500, body: { error: "javascript error: cancelled" } };
    if (said === "times-out") return new Promise(() => {});
    await sleep(LOST_MS);
    return this.#ask(script);
  }

  run(after: number | null, limit: number): void {
    const id = `r${this.settled.length + this.#onTheirWay.size}`;
    const value = after === null ? "new Promise(() => {})" : `new Promise((done) => setTimeout(done, ${after}, "${id}"))`;
    const from = performance.now();
    const one = new Promise<void>((resolve) => {
      const settle = (what: { value: unknown } | { error: Error }) => {
        clearTimeout(tooLate);
        this.#onTheirWay.delete(one);
        this.settled.push({ id, limit, ms: performance.now() - from, ...what });
        resolve();
      };
      const tooLate = setTimeout(settle, limit + 2 * SLACK_MS, { error: new Error("it never settled") });
      this.client.evalJs(`(window.ran("${id}"), ${after === 0 ? `"${id}"` : value})`, limit).then(
        (value) => settle({ value }),
        (error: Error) => settle({ error }),
      );
    });
    this.#onTheirWay.add(one);
  }

  /** Waits for each `run`, also one that starts in the same round. */
  async end(): Promise<void> {
    await sleep(0);
    while (this.#onTheirWay.size > 0) await Promise.all(this.#onTheirWay);
    this.ended = true;
  }

  close(): void {
    this.client.close();
    http.request = this.#request;
    this.#server.close();
  }
}

const app = host<App, Act, null, { closed: boolean; ended: boolean }>({
  open: () => App.open(),
  act: async (app, action) => {
    if (action.op === "run") app.run(action.after, action.limit);
    if (action.op === "fault") app.fault = { next: action.next, times: action.times };
    if (action.op === "late") app.lateMs = action.ms;
    if (action.op === "load") app.load(action.waiting);
    if (action.op === "wait") await sleep(action.ms);
    if (action.op === "close") app.client.close();
    if (action.op === "end") await app.end();
    return null;
  },
  // No times and no counts: a replay would not have the same.
  observe: (app) => ({ closed: app.client.closed, ended: app.ended }),
  close: (app) => app.close(),
});

const LAST_STEP = 6;
const middle: Choice<Act>[] = [
  ...[0, 30, 120, null].flatMap((after) => [400, 800].map((limit) => choice<Act>({ op: "run", after, limit }, 3))),
  ...(["unheard", "unanswered", "silent", "busy", "twice"] as const).flatMap((next) =>
    [1, 3].map((times) => choice<Act>({ op: "fault", next, times }, 2)),
  ),
  ...[50, 600].map((ms) => choice<Act>({ op: "late", ms })),
  ...(["fails", "is-asked-again", "times-out"] as const).map((waiting) => choice<Act>({ op: "load", waiting }, 2)),
  ...[20, 150].map((ms) => choice<Act>({ op: "wait", ms }, 2)),
];

export default test<Act, Record<string, never>, { app: typeof app }>({
  id: "connection",
  maxSteps: LAST_STEP,
  concurrency: 2,
  hosts: { app },
  state: () => ({}),
  choices(w): Choice<Act>[] {
    const { closed, ended } = w.snapshots.app;
    if (ended) return [];
    const end = choice<Act>({ op: "end" }, 2);
    if (w.step >= LAST_STEP) return [end];
    return [...middle, end, ...(closed ? [] : [choice<Act>({ op: "close" }, 2)])];
  },
  act(w, action) {
    w.hosts.app.send(action);
  },
  check(w) {
    // Before the end, a replay would not find the same scripts settled.
    if (!w.snapshots.app.ended) return;
    const { ran, settled, afterClose } = w.apps.app;
    for (const [id, times] of ran) assert(times === 1, "script-runs-once", `${id} ran ${times} times`);
    assert(afterClose === 0, "nothing-after-close", `${afterClose} request(s) after close`);
    for (const { id, limit, ms, value, error } of settled) {
      assert(ms <= limit + SLACK_MS, "settles-in-time", `${id} took ${Math.round(ms)}ms, its limit is ${limit}ms`);
      const gaveUp = / within \d+ms/.test(error?.message ?? "");
      assert(!gaveUp || ms >= limit - 10, "settles-in-time", `${id} gave up after ${Math.round(ms)}ms, its limit is ${limit}ms`);
      if (error === undefined) {
        assert(value === id && ran.has(id), "answer-is-its-own", `${id} gave ${JSON.stringify(value)}`);
      } else if (!(error instanceof BridgeTimeoutError) && !error.message.endsWith("the client was closed")) {
        assert(!ran.has(id), "refusal-means-nothing-ran", `${id} ran, and gave ${error.message}`);
      }
    }
  },
});
