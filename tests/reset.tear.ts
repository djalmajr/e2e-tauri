/**
 * `session.reset` and `session.restart` in orders nobody wrote, while a command
 * of the test before still runs, the page saves its state, or it goes elsewhere
 * by itself. The sockets are real, and so is the time they take: a failure may
 * need more than one replay to show again.
 *
 * Neither waits, so the rest comes while it is on its way.
 */
import { assert, choice, g, generated, host, test, type Choice } from "@anomaly/tear/mbt";
import { EngineError } from "e2e/engine";
import { tauri, type TauriFixture } from "../src/index.ts";
import { type PluginAnswer, type PluginRequest, PluginServer } from "./plugin-server.ts";

/** A request that waits as the page loads again, on Linux, on macOS and on Windows. */
type Waiting = "fails" | "is-asked-again" | "times-out";
/** From now on, in ms: an answer on its way, a page that loads, and one that gets ready. */
interface Pace {
  answer: number;
  load: number;
  ready: number;
  waiting: Waiting;
}
type Act =
  /** Saves its name in the storage once it is over. */
  | { op: "command"; after: number }
  /** The app saves its state. */
  | { op: "save"; when: "now" | "later" | "leaving" }
  /** The app goes elsewhere. */
  | { op: "go"; to: string; after: number }
  | { op: "reset" | "restart"; pace: Pace }
  | { op: "fault"; next: "unheard" | "unanswered" }
  | { op: "wait"; ms: number }
  | { op: "end" };
interface Session {
  kind: "reset" | "restart";
  ms: number;
  /** The number of the first load that can come after it was asked for. */
  from: number;
  /** How many times the app went elsewhere meanwhile. */
  goes: number;
  /** The number of the last load that clears the storage: one from a page of the app's site. */
  cleared?: number;
  error?: Error;
  /** What the page said the last time it was asked, and the last time it was asked if it is ready. */
  last?: Said;
  lastReady?: Said;
  /** The name of what is in the storage of the app, and the number of the page that saved it. */
  kept: [string, number][];
  /** How many times that storage lost something meanwhile. */
  losses: number;
}
interface Said {
  page: number;
  address: string;
  ready: boolean;
  marked: boolean;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** Until the plugin runs a script again. It is 750 ms there, longer than most of the limits here. */
const LOST_MS = 50;
const COMMAND_MS = 400;
/** Far more than the loads take, so that a slow computer does not fail them. */
const READY_MS = 4_000;
const SESSION_MS = 20_000;
/** How long after its limit each can settle. */
const SLACK_MS = 2_000;
const TITLE = "Sample App (e2e)";
const OPENED_AT = "http://localhost/";
const OTHER_SITE = "https://example.com/";
const siteOf = (address: string) => new URL(address).origin;

/** The names of what is saved, and the number of the page that saved each. */
class Store extends Map<string, number> {
  /** How many times it lost something. */
  losses = 0;
  setItem(name: string, page: number): void {
    this.set(name, page);
  }
  override clear(): void {
    if (this.size > 0) this.losses++;
    super.clear();
  }
}

class Page {
  readonly window: Record<string, unknown>;
  readonly #globals: Record<string, unknown>;
  readonly #listeners: [string, () => void][] = [];
  readonly #timers = new Set<ReturnType<typeof setTimeout>>();
  #gone!: (waiting: Waiting) => void;
  readonly #left = new Promise<Waiting>((resolve) => (this.#gone = resolve));

  constructor(
    readonly number: number,
    readonly address: string,
    readonly stores: Store[],
    readyAfter: number,
    ran: (command: string) => void,
    load: (address: string) => void,
  ) {
    const { protocol, host, origin } = new URL(address);
    const location = { href: address, protocol, host, reload: () => load(location.href), replace: load };
    const invoke = async (command: string) => (command.endsWith("title") ? TITLE : ["main"]);
    this.window = { ran, page: number, isReady: readyAfter === 0, __TAURI_INTERNALS__: { invoke } };
    this.#globals = {
      window: this.window,
      location,
      history: {
        replaceState(_state: unknown, _title: unknown, to: string) {
          if (siteOf(to) !== origin) throw new Error("SecurityError");
          location.href = to;
        },
      },
      performance: { getEntriesByType: () => [{ name: address }] },
      localStorage: stores[0],
      sessionStorage: stores[1],
      addEventListener: this.on,
      setTimeout: this.later,
    };
    if (readyAfter > 0) this.later(() => (this.window.isReady = true), readyAfter);
  }

  readonly on = (event: string, listener: () => void) => void this.#listeners.push([event, listener]);

  /** A timer of the page, which ends with it. */
  readonly later = (what: (value?: unknown) => void, ms: number, value?: unknown) =>
    void this.#timers.add(setTimeout(what, ms, value));

  /** What the script gives, unless the page goes away first. */
  ask(script: string): Promise<{ value: unknown } | Waiting> {
    const answer = new Promise<{ value: unknown }>((done) =>
      new Function(...Object.keys(this.#globals), "done", `(function () { ${script} }).apply(null, [done]);`)(
        ...Object.values(this.#globals),
        done,
      ),
    );
    return Promise.race([answer, this.#left]);
  }

  leave(waiting: Waiting): void {
    for (const last of ["visibilitychange", "pagehide", "unload"]) {
      for (const [event, listener] of this.#listeners) if (event === last) listener();
    }
    for (const timer of this.#timers) clearTimeout(timer);
    this.#gone(waiting);
  }
}

class App {
  /** Who asked for each load, and whether from a page of the app's site. A page has the number of its load. */
  readonly loads: { by: "app" | "engine"; atHome: boolean }[] = [];
  /** Each command as it runs, whatever becomes of its page. */
  readonly ran: { command: string; page: number }[] = [];
  readonly commands: { name: string; sessions: number; ms: number; value?: unknown; error?: Error }[] = [];
  readonly sessions: Session[] = [];
  disturbed = false;
  ended = false;
  fault: "unheard" | "unanswered" | null = null;
  pace: Pace = { answer: 0, load: 0, ready: 0, waiting: "fails" };
  readonly #stores = new Map<string, Store[]>();
  readonly #onTheirWay = new Set<Promise<void>>();
  #coming: ReturnType<typeof setTimeout> | undefined;
  #isComing = false;
  #page = this.#newPage(OPENED_AT);
  #asked = 0;
  #last: Said | undefined;
  #lastReady: Said | undefined;
  busy = false;
  #engine!: ReturnType<typeof tauri>;
  #fixture!: TauriFixture;
  readonly #server = new PluginServer((request) => this.#eval(request));

  static async open(): Promise<App> {
    const app = new App();
    const bridgePort = await app.#server.listen();
    const { signal } = new AbortController();
    app.#engine = tauri({ mode: "attach", bridgePort, expectedTitle: TITLE, ready: "window.isReady", readyTimeoutMs: READY_MS });
    await app.#engine.init!({ signal, log: () => {}, projectRoot: "." } as never);
    app.#fixture = (app.#engine as any).fixtures.tauri({
      operation: () => ({ timeoutMs: COMMAND_MS, signal }),
      fixture: (_: string, surface: object) => surface,
    });
    return app;
  }

  storesOf(address: string): Store[] {
    const site = siteOf(address);
    if (!this.#stores.has(site)) this.#stores.set(site, [new Store(), new Store()]);
    return this.#stores.get(site)!;
  }

  #newPage(address: string, number = 0): Page {
    const page = new Page(
      number,
      address,
      this.storesOf(address),
      this.pace.ready,
      (command) => this.ran.push({ command, page: number }),
      (to) => page === this.#page && this.#load(to, "engine"),
    );
    // As apps do once they are open, so that each reset has something to clear.
    for (const store of page.stores) store.setItem(`page ${number}`, number);
    return page;
  }

  /** The page stays until the next one comes. The last load that was asked for wins. */
  #load(address: string, by: "app" | "engine"): void {
    this.loads.push({ by, atHome: siteOf(this.#page.address) === siteOf(OPENED_AT) });
    const number = this.loads.length;
    clearTimeout(this.#coming);
    this.#isComing = true;
    this.#coming = setTimeout(() => {
      this.#isComing = false;
      this.#page.leave(this.pace.waiting);
      this.#page = this.#newPage(address, number);
    }, this.pace.load);
  }

  async #eval({ script, timeout_ms }: PluginRequest): Promise<PluginAnswer> {
    const { fault } = this;
    this.fault = null;
    if (fault === "unheard") return "drop";
    const timedOut = sleep(timeout_ms).then(() => ({
      status: 500,
      body: { error: "script timeout: Script execution timed out" },
    }));
    const answer = await Promise.race([this.#ask(script), timedOut]);
    await sleep(this.pace.answer);
    return fault === "unanswered" ? "drop" : answer;
  }

  async #ask(script: string): Promise<PluginAnswer> {
    const { number, address, window } = this.#page;
    const asksIfReady = script.includes("window.isReady");
    if (asksIfReady || script.includes("getEntriesByType")) {
      this.#last = { page: number, address, ready: window.isReady === true, marked: "__e2eTauriPageMark" in window };
      if (asksIfReady) this.#lastReady = this.#last;
    }
    const said = await this.#page.ask(script);
    if (typeof said === "object") return { status: 200, body: { value: said.value } };
    if (said === "fails") return { status: 500, body: { error: "javascript error: cancelled" } };
    if (said === "times-out") return new Promise(() => {});
    await sleep(LOST_MS);
    return this.#ask(script);
  }

  /** Does not wait for `work`, whose end `settle` hears of. */
  #start(work: Promise<unknown>, limit: number, settle: (what: { value?: unknown; error?: Error; ms: number }) => void): void {
    const from = performance.now();
    const tooLate = sleep(limit + 2 * SLACK_MS).then(() => Promise.reject(new Error("it never settled")));
    const one: Promise<void> = Promise.race([work, tooLate])
      .then((value) => ({ value }), (error: Error) => ({ error }))
      .then((what) => {
        this.#onTheirWay.delete(one);
        settle({ ...what, ms: performance.now() - from });
      });
    this.#onTheirWay.add(one);
  }

  command(after: number): void {
    const name = `c${++this.#asked}`;
    const sessions = this.sessions.length + Number(this.busy);
    const save = `localStorage.setItem("${name}", window.page), "${name}"`;
    const work = after === 0 ? save : `new Promise((done) => setTimeout(() => done((${save})), ${after}))`;
    this.#start(this.#fixture.evalJs(`(window.ran("${name}"), ${work})`), COMMAND_MS, (what) =>
      this.commands.push({ name, sessions, ...what }),
    );
  }

  save(when: "now" | "later" | "leaving"): void {
    const page = this.#page;
    const name = `s${++this.#asked}`;
    const save = () => page.stores.forEach((store) => store.setItem(name, page.number));
    if (when === "now") save();
    if (when === "later") page.later(save, 60);
    if (when === "leaving") page.on("pagehide", save);
  }

  go(to: string, after: number): void {
    this.disturbed = true;
    if (after === 0) this.#load(to, "app");
    else this.#page.later(() => this.#load(to, "app"), after);
  }

  /** One at a time, as in the CLI. */
  session(kind: "reset" | "restart", pace: Pace): void {
    if (this.busy) return;
    this.busy = true;
    this.pace = pace;
    const from = this.loads.length + (this.#isComing ? 0 : 1);
    this.#last = this.#lastReady = undefined;
    const stores = this.storesOf(OPENED_AT);
    const losses = () => stores.reduce((sum, store) => sum + store.losses, 0);
    const lossesBefore = losses();
    const context = { timeoutMs: SESSION_MS, signal: new AbortController().signal };
    this.#start(this.#engine.session![kind]!(context as never), SESSION_MS, ({ ms, error }) => {
      const since = this.loads.map((load, at) => ({ ...load, number: at + 1 })).slice(from - 1);
      this.sessions.push({
        kind,
        ms,
        from,
        goes: since.filter(({ by }) => by === "app").length,
        cleared: since.findLast(({ by, atHome }) => by === "engine" && atHome)?.number,
        error,
        last: this.#last,
        lastReady: this.#lastReady,
        kept: stores.flatMap((store) => [...store]),
        losses: losses() - lossesBefore,
      });
      this.busy = false;
    });
  }

  /** Waits for each that is on its way, also one that starts in the same round. */
  async end(): Promise<void> {
    await sleep(0);
    while (this.#onTheirWay.size > 0) await Promise.all(this.#onTheirWay);
    this.ended = true;
  }

  close(): void {
    clearTimeout(this.#coming);
    this.#page.leave("fails");
    void this.#engine.dispose?.(undefined as never);
    this.#server.close();
  }
}

const app = host<App, Act, null, { busy: boolean; ended: boolean }>({
  open: () => App.open(),
  act: async (app, action) => {
    if (action.op === "command") app.command(action.after);
    if (action.op === "save") app.save(action.when);
    if (action.op === "go") app.go(action.to, action.after);
    if (action.op === "reset" || action.op === "restart") app.session(action.op, action.pace);
    if (action.op === "fault") {
      app.disturbed = true;
      app.fault = action.next;
    }
    if (action.op === "wait") await sleep(action.ms);
    if (action.op === "end") await app.end();
    return null;
  },
  // No times and no counts: a replay would not have the same.
  observe: ({ busy, ended }) => ({ busy, ended }),
  close: (app) => app.close(),
});

const LAST_STEP = 7;
const PACE = g.object({
  answer: g.element([0, 30]),
  load: g.element([0, 40, 120, 300]),
  // The engine asks each 200 ms.
  ready: g.element([0, 250]),
  waiting: g.element(["fails", "is-asked-again", "times-out"] as const),
});

export default test<Act, Record<string, never>, { app: typeof app }>({
  id: "reset",
  maxSteps: LAST_STEP,
  concurrency: 2,
  hosts: { app },
  state: () => ({}),
  choices(w): Choice<Act>[] {
    const { busy, ended } = w.snapshots.app;
    if (ended) return [];
    const end = choice<Act>({ op: "end" });
    if (w.step >= LAST_STEP) return [end];
    const sessions = [
      generated<Act>("reset", g.object({ op: "reset", pace: PACE }), 6),
      generated<Act>("restart", g.object({ op: "restart", pace: PACE }), 2),
    ];
    return [
      ...(busy ? [] : sessions),
      generated<Act>("command", g.object({ op: "command", after: g.element([0, 60, 300]) }), 3),
      generated<Act>("save", g.object({ op: "save", when: g.element(["now", "later", "leaving"] as const) }), 3),
      generated<Act>("go", g.object({ op: "go", to: g.element([OPENED_AT, `${OPENED_AT}other`, OTHER_SITE]), after: g.element([0, 60]) }), 5),
      generated<Act>("fault", g.object({ op: "fault", next: g.element(["unheard", "unanswered"] as const) })),
      generated<Act>("wait", g.object({ op: "wait", ms: g.element([20, 150]) }), 3),
      end,
    ];
  },
  act(w, action) {
    w.hosts.app.send(action);
  },
  check(w) {
    // Judged once all is over: a replay does not find the same ones over at each step.
    if (!w.snapshots.app.ended) return;
    const { commands, sessions, ran, loads, disturbed } = w.apps.app;
    const isIntact = w.apps.app.storesOf(OTHER_SITE).every(({ losses }) => losses === 0);
    assert(isIntact, "another-site-keeps-its-own", "the storage of the other site was cleared");
    for (const { name, ms, value, error, sessions: before } of commands) {
      assert(ms <= COMMAND_MS + SLACK_MS, "settles-in-time", `${name} took ${Math.round(ms)}ms`);
      assert(error !== undefined || value === name, "command-stays-in-its-page", `${name} gave ${JSON.stringify(value)}`);
      const pages = ran.filter(({ command }) => command === name).map(({ page }) => page);
      assert(pages.length <= 1, "command-stays-in-its-page", `${name} ran ${pages.length} times`);
      const next = sessions[before];
      const fresh = next && loads.findIndex(({ by }, at) => by === "engine" && at + 1 >= next.from) + 1;
      assert(!fresh || pages.every((page) => page < fresh), "command-stays-in-its-page", `${name} ran in a page after a ${next?.kind}`);
    }
    let hasFailed = false;
    for (const { kind, ms, from, goes, cleared, error, last, lastReady, kept, losses } of sessions) {
      assert(ms <= SESSION_MS + SLACK_MS, "settles-in-time", `a ${kind} took ${Math.round(ms)}ms`);
      if (error) {
        hasFailed = true;
        assert(disturbed, "works-when-undisturbed", `a ${kind} gave ${error.message}`);
        assert(error instanceof EngineError && !/no response|undefined/.test(error.message), "refusal-says-why", `a ${kind} gave ${error.message}`);
        continue;
      }
      // Judged as the engine last saw it: the page can go elsewhere right after.
      const isFresh = lastReady !== undefined && lastReady.page >= from && lastReady.ready && !lastReady.marked;
      assert(isFresh, "page-is-fresh", `after a ${kind}: ${JSON.stringify(lastReady)}, and the first load was ${from}`);
      // One that goes elsewhere each time it loads stays there.
      assert(goes > 1 || last?.address === OPENED_AT, "page-is-where-it-opened", `after a ${kind}: ${last?.address}`);
      if (kind === "restart") {
        // A reset that failed can still clear, as its page leaves.
        assert(hasFailed || losses === 0, "restart-keeps-the-storage", `it lost something ${losses} times`);
        continue;
      }
      // Nor can the storage of one that goes to another site each time be cleared.
      if (goes > 1 && cleared === undefined) continue;
      // What a page saved since is of the app as it starts.
      const old = kept.filter(([, page]) => page < (cleared ?? from));
      assert(old.length === 0, "storage-is-clear", `after a reset that cleared at load ${cleared}: ${JSON.stringify(old)}`);
    }
  },
});
