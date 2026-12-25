/**
 * The page through `tauri-plugin-wdio-webdriver` 2, a WebDriver server inside
 * the app. Scripts go through the plugin's own `/wdio/eval`, which names the
 * window and sets the time limit in each request. The engine makes its actions
 * by script, so it uses none of the element commands.
 */
import { randomUUID } from "node:crypto";
import { BridgeError, BridgeTimeoutError, type TauriBridgeClient } from "./bridge.ts";
import type { BridgeWindowInfo } from "./options.ts";

/** What the engine asks of the app, whatever plugin it has. */
export type PageClient = Pick<
  TauriBridgeClient,
  "name" | "closed" | "listWindows" | "evalJs" | "invoke" | "resize" | "emit" | "close"
>;

/** The page's side can take this much longer to say that the time is over. */
const ANSWER_GRACE_MS = 500;
/** The server itself waits 10 s for the window. */
const SESSION_MS = 11_000;
/** Scripts that ended and whose outcome the page keeps. */
const KEPT_RUNS = 200;
/** The plugin waits 750 ms before it sends a script again. */
const REPEAT_MS = 700;

const parses = (body: string): boolean => {
  try {
    new Function(body);
    return true;
  } catch {
    return false;
  }
};

/** As the bridge does: an expression gives its value, and statements none. */
export function asyncBody(script: string): string {
  const expression = script.trim().replace(/;+$/, "");
  const body = `return (${expression}\n);`;
  return parses(`return async () => { ${body} }`) ? body : script;
}

/** `page`: the script did not run, because it was meant for another page. */
type Outcome = { json: string } | { failed: string } | { page: string };

/**
 * On macOS the plugin sends a script again when WebKit loses its answer, and a
 * tap must not happen twice. So the page keeps what each script gave. Loading
 * loses that, and it loses the answer too: for this, a page has the name of the
 * first script that reaches it, and runs only the scripts that know its name.
 */
export function pageScript(script: string, id: string, knownPage: string | null): string {
  return `const __e2eTauriScript = async () => { ${asyncBody(script)}
};
((script, id, knownPage, done) => {
  const say = (value) => done({ ok: true, value });
  const page = window.__e2eTauriPage || (window.__e2eTauriPage = { name: id, runs: new Map(), ended: [] });
  if (page.name !== knownPage) return say({ page: page.name });
  let run = page.runs.get(id);
  if (!run) {
    run = script();
    page.runs.set(id, run);
    const end = () => {
      page.ended.push(id);
      if (page.ended.length > ${KEPT_RUNS}) page.runs.delete(page.ended.shift());
    };
    run.then(end, end);
  }
  run.then((value) => JSON.stringify(value) || "null").then(
    (json) => say({ json }),
    (error) => say({ failed: String((error && error.message) || error) }),
  );
})(__e2eTauriScript, ${JSON.stringify(id)}, ${JSON.stringify(knownPage)}, arguments[arguments.length - 1]);`;
}

/** Why no answer came: `fetch` itself only says that it failed. */
function describeFailure(err: unknown): string {
  const { cause, code, message } = err as Error & { code?: unknown };
  const reason = (cause as { code?: string } | undefined)?.code ?? code;
  return typeof reason === "string" ? reason : message;
}

export class WebDriverClient implements PageClient {
  readonly name = "WebDriver";
  /** The window every command acts on. */
  readonly windowLabel: string;
  readonly #base: string;
  readonly #stop = new AbortController();
  #session: string | null = null;
  /** The name of the page that gave the last answer. */
  #page: string | null = null;
  /** Whether the plugin can send a script again: on macOS, or not known yet. */
  #repeats = true;

  private constructor(base: string, windowLabel: string) {
    this.#base = base;
    this.windowLabel = windowLabel;
  }

  /** Rejects unless what listens there answers as a WebDriver server. */
  static async connect(
    host: string,
    port: number,
    timeoutMs: number,
    windowLabel = "main",
  ): Promise<WebDriverClient> {
    const client = new WebDriverClient(`http://${host}:${port}`, windowLabel);
    const status = (await client.#ask("GET", "/status", undefined, timeoutMs)) as
      | { ready?: unknown }
      | null
      | undefined;
    if (typeof status?.ready !== "boolean") {
      throw new BridgeError("/status did not answer as a WebDriver server");
    }
    return client;
  }

  get closed(): boolean {
    return this.#stop.signal.aborted;
  }

  async #ask(method: string, path: string, body: unknown, timeoutMs: number): Promise<unknown> {
    if (this.closed) throw new BridgeError("WebDriver client is closed");
    const limit = AbortSignal.timeout(timeoutMs);
    let response: Response;
    let text: string;
    try {
      response = await fetch(this.#base + path, {
        method,
        redirect: "error",
        signal: AbortSignal.any([this.#stop.signal, limit]),
        ...(body === undefined
          ? {}
          : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      });
      text = await response.text();
    } catch (err) {
      if (limit.aborted) {
        throw new BridgeTimeoutError(`no answer to ${path} within ${timeoutMs}ms`);
      }
      throw new BridgeError(`${path} got no answer: ${describeFailure(err)}`);
    }
    let answer: { value?: unknown; error?: string } | null;
    try {
      answer = JSON.parse(text) as typeof answer;
    } catch {
      // A request the server cannot read is refused in plain text.
      throw new BridgeError(`${path} answered ${response.status}: ${text.slice(0, 200)}`);
    }
    if (response.ok) return answer?.value;
    const value = answer?.value as { error?: string; message?: string } | undefined;
    const message = answer?.error ?? `${value?.error}: ${value?.message}`;
    if (message.startsWith("script timeout")) throw new BridgeTimeoutError(message);
    throw new BridgeError(message);
  }

  /** On Windows, a session also makes the page behave as if in front. */
  async #inSession(): Promise<string> {
    if (this.#session === null) {
      const { sessionId, capabilities } = (await this.#ask(
        "POST",
        "/session",
        {
          capabilities: {
            alwaysMatch: { "wdio:tauriServiceOptions": { windowLabel: this.windowLabel } },
          },
        },
        SESSION_MS,
      )) as { sessionId: string; capabilities: { platformName?: string } };
      this.#session = `/session/${sessionId}`;
      this.#repeats = capabilities.platformName === "macos";
    }
    return this.#session;
  }

  /** What Tauri says of a window. The page asks, so it needs the permission. */
  #ofWindow(...what: string[]): string {
    const args = JSON.stringify({ label: this.windowLabel });
    return `Promise.all(${JSON.stringify(what)}.map((name) =>
      window.__TAURI_INTERNALS__.invoke("plugin:window|" + name, ${args})))`;
  }

  /** The labels of all windows, and the title of the one to test. */
  async listWindows(timeoutMs = 4_500): Promise<BridgeWindowInfo[]> {
    let answer: [string[], string] | null;
    try {
      answer = (await this.evalJs(
        `window.__TAURI_INTERNALS__ ? ${this.#ofWindow("get_all_windows", "title")} : null`,
        timeoutMs,
      )) as typeof answer;
    } catch (err) {
      // The window is not there yet.
      const others = /Window '.*' not found\. Available: \[(.*)\]/.exec((err as Error).message)?.[1];
      if (others === undefined) throw err;
      return others.split(", ").filter(Boolean).map((label) => ({ label }));
    }
    if (answer === null) return []; // Its page has not loaded.
    await this.#inSession();
    const [labels, title] = answer;
    return labels.map((label) => (label === this.windowLabel ? { label, title } : { label }));
  }

  async evalJs(script: string, timeoutMs = 4_500, afterRead = false): Promise<unknown> {
    const deadline = performance.now() + timeoutMs;
    // Without a name, no page runs the script: each only tells its own, which
    // it can do twice. The wait for a page that is still opening goes there.
    let page = this.#repeats && !afterRead ? null : this.#page;
    for (;;) {
      const sentAt = performance.now();
      const outcome = await this.#run(script, page, Math.ceil(deadline - sentAt));
      if ("json" in outcome) return JSON.parse(outcome.json);
      if ("failed" in outcome) throw new BridgeError(`script failed: ${outcome.failed}`);
      this.#page = outcome.page;
      // Another page has loaded. Soon enough, it is the first to see the script,
      // which can go again. Later, the page before may have run it.
      const now = performance.now();
      const mayHaveRun = page !== null && this.#repeats && now - sentAt >= REPEAT_MS;
      if (mayHaveRun || now >= deadline) {
        throw new BridgeTimeoutError("another page loaded before the script gave its answer");
      }
      page = outcome.page;
    }
  }

  async #run(script: string, page: string | null, timeoutMs: number): Promise<Outcome> {
    try {
      return (await this.#ask(
        "POST",
        "/wdio/eval",
        {
          script: pageScript(script, randomUUID(), page),
          window_label: this.windowLabel,
          timeout_ms: timeoutMs,
          element_refs: false,
        },
        timeoutMs + ANSWER_GRACE_MS,
      )) as Outcome;
    } catch (err) {
      if (err instanceof BridgeTimeoutError) throw err;
      throw new BridgeError(`script failed: ${(err as Error).message}`);
    }
  }

  /** Invoke a Tauri command from inside the webview. */
  async invoke(
    command: string,
    args: Record<string, unknown> = {},
    timeoutMs = 4_500,
  ): Promise<unknown> {
    try {
      return await this.evalJs(
        `window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)}, ${JSON.stringify(args)})`,
        timeoutMs,
      );
    } catch (err) {
      if (err instanceof BridgeTimeoutError) throw err;
      throw new BridgeError(`tauri invoke ${command} failed: ${(err as Error).message}`);
    }
  }

  /**
   * Sets the inner size, as the bridge does. The endpoint takes the size of the
   * whole window, so what Tauri says the frame adds goes on top. Without a
   * window manager, as in Xvfb, the outer size can be the smaller one: then
   * there is no frame.
   */
  async resize(width: number, height: number): Promise<void> {
    const rect = `${await this.#inSession()}/window/rect`;
    type Size = { width: number; height: number };
    const outer = (await this.#ask("GET", rect, undefined, 4_500)) as Size;
    const [inner, scale] = (await this.evalJs(this.#ofWindow("inner_size", "scale_factor"))) as [
      Size,
      number,
    ];
    const frame = (side: "width" | "height") =>
      Math.max(0, outer[side] - Math.round(inner[side] / scale));
    await this.#ask(
      "POST",
      rect,
      { width: width + frame("width"), height: height + frame("height") },
      10_000,
    );
  }

  async emit(event: string, payload: unknown = null, timeoutMs = 4_500): Promise<unknown> {
    return this.invoke("plugin:event|emit", { event, payload }, timeoutMs);
  }

  close(): void {
    if (this.closed) return;
    this.#stop.abort();
    if (this.#session === null) return;
    // For an app that stays open. One that is closing may not answer.
    fetch(this.#base + this.#session, {
      method: "DELETE",
      signal: AbortSignal.timeout(1_000),
    }).catch(() => {});
  }
}
