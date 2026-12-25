/**
 * The page through `tauri-plugin-wdio-webdriver` 2, a WebDriver server inside
 * the app. Scripts go through the plugin's own `/wdio/eval`, which names the
 * window and sets the time limit in each request. The engine makes its actions
 * by script, so it uses none of the element commands.
 */
import { randomUUID } from "node:crypto";
import { request } from "node:http";
import { BridgeError, BridgeTimeoutError, type TauriBridgeClient } from "./bridge.ts";
import type { BridgeWindowInfo } from "./options.ts";

/** What the engine asks of the app, whatever plugin it has. */
export type PageClient = Pick<
  TauriBridgeClient,
  "name" | "closed" | "listWindows" | "evalJs" | "invoke" | "resize" | "screenshot" | "emit" | "close"
>;

/** The page's side can take this much longer to say that the time is over. */
const ANSWER_GRACE_MS = 500;
/** The server itself waits 10 s for the window. */
const SESSION_MS = 11_000;
/** Outcomes the page keeps after it gave them. */
const KEPT_RUNS = 200;

const parses = (body: string): boolean => {
  try {
    new Function(body);
    return true;
  } catch {
    return false;
  }
};

/**
 * The script as a function. As over the bridge, an expression gives its value,
 * and statements none. Only one that waits is `async`: the others give their
 * value at once.
 */
export function scriptFunction(script: string): string {
  const open = /\bawait\b/.test(script) ? "async () => {" : "() => {";
  const expression = `${open} return (${script.trim().replace(/;+$/, "")}\n); }`;
  return parses(`return ${expression}`) ? expression : `${open} ${script}\n}`;
}

/** What the page says of a script. `lost`: it knows nothing of it. */
type Outcome = { json: string } | { failed: string } | { pending: true } | { lost: true };

const PAGE_SOURCE = `
  const runs = window.__e2eTauriRuns || (window.__e2eTauriRuns = { byId: new Map(), given: [] });
  const give = (id, outcome) => {
    runs.given.push(id);
    if (runs.given.length > ${KEPT_RUNS}) runs.byId.delete(runs.given.shift());
    done({ ok: true, value: outcome });
  };`;

/**
 * Runs a script, and answers before it returns to the page: with the outcome,
 * or, for one that waits, that it has started. On macOS the plugin sends a
 * script again when WebKit loses the answer, also to the next page. An answer
 * given this soon is on its way before the page can go, so a script that comes
 * again did not run, unless this page knows it.
 */
export function startScript(script: string, id: string): string {
  return `const __e2eTauriScript = ${scriptFunction(script)};
((script, id, done) => {${PAGE_SOURCE}
  const valueOf = (value) => ({ json: JSON.stringify(value) || "null" });
  const errorOf = (error) => ({ failed: String((error && error.message) || error) });
  let run = runs.byId.get(id);
  if (!run) {
    run = {};
    runs.byId.set(id, run);
    try {
      const value = script();
      if (value && typeof value.then === "function") {
        run.waiting = Promise.resolve(value).then(valueOf).catch(errorOf);
      } else {
        run.outcome = valueOf(value);
      }
    } catch (error) {
      run.outcome = errorOf(error);
    }
  }
  if (run.outcome) give(id, run.outcome); else done({ ok: true, value: { pending: true } });
})(__e2eTauriScript, ${JSON.stringify(id)}, arguments[arguments.length - 1]);`;
}

/** Waits for a script that has started. It can be asked twice. */
export function outcomeScript(id: string): string {
  return `((id, done) => {${PAGE_SOURCE}
  const run = runs.byId.get(id);
  if (run) run.waiting.then((outcome) => give(id, outcome)); else done({ ok: true, value: { lost: true } });
})(${JSON.stringify(id)}, arguments[arguments.length - 1]);`;
}

/**
 * One request, over a connection of its own. Not with `fetch`: on macOS, that of
 * Node 24.20 and others ends the whole process, with an error nobody can catch,
 * when the app drops the connection as it opens.
 */
function send(
  url: string,
  method: string,
  body: unknown,
  signal: AbortSignal,
): Promise<{ readonly status: number; readonly text: string }> {
  const content = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const sent = request(url, {
      method,
      agent: false,
      signal,
      headers:
        content === undefined
          ? {}
          : { "content-type": "application/json", "content-length": Buffer.byteLength(content) },
    });
    sent.on("error", reject);
    // Without this, nothing would say that such an answer is none.
    sent.on("upgrade", (_response, socket) => {
      socket.destroy();
      reject(new Error("it answered in another protocol"));
    });
    sent.on("response", async (response) => {
      try {
        const parts: Buffer[] = [];
        for await (const part of response) parts.push(part as Buffer);
        resolve({ status: response.statusCode ?? 0, text: Buffer.concat(parts).toString("utf8") });
      } catch (err) {
        reject(err);
      }
    });
    sent.end(content);
  });
}

export class WebDriverClient implements PageClient {
  readonly name = "WebDriver";
  /** The window every command acts on. */
  readonly windowLabel: string;
  readonly #base: string;
  readonly #stop = new AbortController();
  #session: string | null = null;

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
    const signal = AbortSignal.any([this.#stop.signal, limit]);
    let status: number;
    let text: string;
    try {
      ({ status, text } = await send(this.#base + path, method, body, signal));
    } catch (err) {
      if (limit.aborted) {
        throw new BridgeTimeoutError(`no answer to ${path} within ${timeoutMs}ms`);
      }
      if (this.closed) throw new BridgeError(`${path} got no answer: the client was closed`);
      const { code, message } = err as NodeJS.ErrnoException;
      throw new BridgeError(`${path} got no answer: ${code ?? message}`);
    }
    let answer: { value?: unknown; error?: string } | null;
    try {
      answer = JSON.parse(text) as typeof answer;
    } catch {
      // A request the server cannot read is refused in plain text.
      throw new BridgeError(`${path} answered ${status}: ${text.slice(0, 200)}`);
    }
    if (status === 200) return answer?.value;
    const value = answer?.value as { error?: string; message?: string } | undefined;
    const message = answer?.error ?? `${value?.error}: ${value?.message}`;
    if (message.startsWith("script timeout")) throw new BridgeTimeoutError(message);
    throw new BridgeError(message);
  }

  /** On Windows, a session also makes the page behave as if in front. */
  async #inSession(): Promise<string> {
    if (this.#session === null) {
      const { sessionId } = (await this.#ask(
        "POST",
        "/session",
        {
          capabilities: {
            alwaysMatch: { "wdio:tauriServiceOptions": { windowLabel: this.windowLabel } },
          },
        },
        SESSION_MS,
      )) as { sessionId: string };
      this.#session = `/session/${sessionId}`;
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

  async evalJs(script: string, timeoutMs = 4_500): Promise<unknown> {
    const deadline = performance.now() + timeoutMs;
    const id = randomUUID();
    let outcome: Outcome;
    try {
      outcome = await this.#run(startScript(script, id), timeoutMs);
    } catch (err) {
      if (err instanceof BridgeTimeoutError) throw err;
      throw new BridgeError(`script failed: ${(err as Error).message}`);
    }
    if ("pending" in outcome) outcome = await this.#outcomeOf(id, deadline);
    if ("json" in outcome) return JSON.parse(outcome.json);
    throw new BridgeError(`script failed: ${"failed" in outcome ? outcome.failed : "no outcome"}`);
  }

  /** It has started: without its outcome, nobody knows what it did. */
  async #outcomeOf(id: string, deadline: number): Promise<Outcome> {
    let reason = "another page loaded";
    try {
      const left = Math.max(1, Math.ceil(deadline - performance.now()));
      const outcome = await this.#run(outcomeScript(id), left);
      if (!("lost" in outcome)) return outcome;
    } catch (err) {
      if (err instanceof BridgeTimeoutError) throw err;
      reason = (err as Error).message;
    }
    throw new BridgeTimeoutError(`the script started, and gave no answer: ${reason}`);
  }

  async #run(script: string, timeoutMs: number): Promise<Outcome> {
    return (await this.#ask(
      "POST",
      "/wdio/eval",
      {
        script,
        window_label: this.windowLabel,
        timeout_ms: timeoutMs,
        element_refs: false,
      },
      timeoutMs + ANSWER_GRACE_MS,
    )) as Outcome;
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

  /** The visible part of the page, as a PNG. */
  async screenshot(timeoutMs = 10_000): Promise<Uint8Array> {
    const path = `${await this.#inSession()}/screenshot`;
    return Buffer.from((await this.#ask("GET", path, undefined, timeoutMs)) as string, "base64");
  }

  async emit(event: string, payload: unknown = null, timeoutMs = 4_500): Promise<unknown> {
    return this.invoke("plugin:event|emit", { event, payload }, timeoutMs);
  }

  close(): void {
    if (this.closed) return;
    this.#stop.abort();
    if (this.#session === null) return;
    // For an app that stays open. One that is closing may not answer.
    send(this.#base + this.#session, "DELETE", undefined, AbortSignal.timeout(1_000)).catch(() => {});
  }
}
