/**
 * Experiment (issue 48): the page through `tauri-plugin-wdio-webdriver` 2.0.0,
 * a WebDriver server inside the app, with the methods of `TauriBridgeClient`.
 * Scripts go through the plugin's own `/wdio/eval`, which names the window and
 * sets the time limit in each request.
 */
import { BridgeError, BridgeTimeoutError, type TauriBridgeClient } from "./bridge.ts";
import type { BridgeWindowInfo } from "./options.ts";

/** What the engine asks of a bridge. */
export type PageClient = Pick<
  TauriBridgeClient,
  "closed" | "listWindows" | "evalJs" | "invoke" | "resize" | "emit" | "close"
>;

/** The page's side can take this much longer to say that the time is over. */
const ANSWER_GRACE_MS = 500;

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

/** What the page made of a script, and how many times it was asked to run it. */
type Outcome = { times: number } & ({ json: string } | { failed: string });

/**
 * On macOS the plugin can run a script again when WebKit loses its answer, so
 * the page keeps what each request gave: a tap must not happen twice. A page
 * that loads in between knows nothing of the first time.
 */
export function pageScript(script: string, id: string): string {
  return `const __e2eTauriScript = async () => { ${asyncBody(script)}
};
((script, id, done) => {
  const runs = window.__e2eTauriRuns || (window.__e2eTauriRuns = new Map());
  let run = runs.get(id);
  if (!run) {
    run = { times: 0, answer: script() };
    runs.set(id, run);
    if (runs.size > 50) runs.delete(runs.keys().next().value);
  }
  run.times += 1;
  const say = (outcome) => done({ ok: true, value: { times: run.times, ...outcome } });
  run.answer.then((value) => JSON.stringify(value) || "null").then(
    (json) => say({ json }),
    (error) => say({ failed: String((error && error.message) || error) }),
  );
})(__e2eTauriScript, ${JSON.stringify(id)}, arguments[arguments.length - 1]);`;
}

export class WebDriverClient implements PageClient {
  readonly #base: string;
  readonly #stop = new AbortController();
  #session: string | null = null;
  /** How many scripts were sent. */
  sent = 0;
  /**
   * How many answers came from a page that was asked twice. The full count is
   * in the log of the app: "DirectEval completion reclaimed".
   */
  repeated = 0;

  private constructor(base: string, readonly windowLabel: string) {
    this.#base = base;
  }

  static async connect(
    host: string,
    port: number,
    handshakeTimeoutMs: number,
    windowLabel = "main",
  ): Promise<WebDriverClient> {
    const client = new WebDriverClient(`http://${host}:${port}`, windowLabel);
    await client.#ask("GET", "/status", undefined, handshakeTimeoutMs);
    return client;
  }

  get closed(): boolean {
    return this.#stop.signal.aborted;
  }

  async #ask(method: string, path: string, body: unknown, timeoutMs: number): Promise<unknown> {
    if (this.closed) throw new BridgeError("bridge client is closed");
    const limit = AbortSignal.timeout(timeoutMs);
    let response: Response;
    let text: string;
    try {
      response = await fetch(this.#base + path, {
        method,
        signal: AbortSignal.any([this.#stop.signal, limit]),
        ...(body === undefined
          ? {}
          : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      });
      text = await response.text();
    } catch (err) {
      if (limit.aborted) {
        throw new BridgeTimeoutError(`webdriver timeout after ${timeoutMs}ms waiting for ${path}`);
      }
      throw new BridgeError(`webdriver ${path} failed: ${(err as Error).message}`);
    }
    let answer: { value?: unknown; error?: string };
    try {
      answer = JSON.parse(text) as typeof answer;
    } catch {
      // A request the server cannot read is refused in plain text.
      throw new BridgeError(`webdriver ${path} answered ${response.status}: ${text}`);
    }
    if (response.ok) return answer.value;
    const value = answer.value as { error?: string; message?: string } | undefined;
    const message = answer.error ?? `${value?.error}: ${value?.message}`;
    if (message.startsWith("script timeout")) {
      throw new BridgeTimeoutError(`webdriver ${path}: ${message}`);
    }
    throw new BridgeError(message);
  }

  /** Opening a session turns on the focus emulation of WebView2. */
  async #inSession(): Promise<string> {
    if (this.#session === null) {
      const created = (await this.#ask(
        "POST",
        "/session",
        {
          capabilities: {
            alwaysMatch: { "wdio:tauriServiceOptions": { windowLabel: this.windowLabel } },
          },
        },
        11_000,
      )) as { sessionId: string };
      this.#session = created.sessionId;
    }
    return `/session/${this.#session}`;
  }

  async listWindows(timeoutMs = 4_500): Promise<BridgeWindowInfo[]> {
    const windows = (await this.evalJs(
      `(async () => {
        const invoke = window.__TAURI_INTERNALS__.invoke;
        const labels = await invoke("plugin:window|get_all_windows");
        return Promise.all(labels.map(async (label) => ({
          label, title: await invoke("plugin:window|title", { label }),
        })));
      })()`,
      timeoutMs,
    ).catch((err: Error) => {
      // The window does not exist yet, or its page has not loaded.
      if (/not found|__TAURI_INTERNALS__/.test(err.message)) return [];
      throw err;
    })) as BridgeWindowInfo[];
    if (windows.length > 0) await this.#inSession();
    return windows;
  }

  async evalJs(script: string, timeoutMs = 4_500): Promise<unknown> {
    const id = `${Date.now()}-${++this.sent}`;
    let outcome: Outcome;
    try {
      outcome = (await this.#ask(
        "POST",
        "/wdio/eval",
        {
          script: pageScript(script, id),
          window_label: this.windowLabel,
          timeout_ms: timeoutMs,
          element_refs: false,
        },
        timeoutMs + ANSWER_GRACE_MS,
      )) as Outcome;
    } catch (err) {
      if (err instanceof BridgeTimeoutError) throw err;
      throw new BridgeError(`execute_js failed: ${(err as Error).message}`);
    }
    if (outcome.times > 1) this.repeated += 1;
    if ("failed" in outcome) throw new BridgeError(`execute_js failed: ${outcome.failed}`);
    return JSON.parse(outcome.json);
  }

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
   * The endpoint takes the size of the whole window. The difference is what
   * Tauri says it is, as for the bridge: on macOS the page can be a title bar
   * shorter than the inner size. Without a window manager, as in Xvfb, the
   * outer size can be the smaller one: then there is no frame.
   */
  async resize(width: number, height: number): Promise<void> {
    const session = await this.#inSession();
    const outer = (await this.#ask("GET", `${session}/window/rect`, undefined, 4_500)) as {
      width: number;
      height: number;
    };
    const inner = (await this.evalJs(`(async () => {
      const ask = (what) => window.__TAURI_INTERNALS__.invoke("plugin:window|" + what, { label: ${JSON.stringify(this.windowLabel)} });
      const [size, scale] = [await ask("inner_size"), await ask("scale_factor")];
      return { width: Math.round(size.width / scale), height: Math.round(size.height / scale) };
    })()`)) as { width: number; height: number };
    await this.#ask(
      "POST",
      `${session}/window/rect`,
      {
        width: width + Math.max(0, outer.width - inner.width),
        height: height + Math.max(0, outer.height - inner.height),
      },
      10_000,
    );
  }

  async emit(event: string, payload: unknown = null, timeoutMs = 4_500): Promise<unknown> {
    return this.invoke("plugin:event|emit", { event, payload }, timeoutMs);
  }

  /** The page as a PNG, in base64. */
  async screenshot(): Promise<string> {
    return (await this.#ask(
      "GET",
      `${await this.#inSession()}/screenshot`,
      undefined,
      31_000,
    )) as string;
  }

  close(): void {
    this.#stop.abort();
  }
}
