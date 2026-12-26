/**
 * The page through `tauri-plugin-wdio-webdriver` 2, a WebDriver server inside
 * the app. Scripts go through the plugin's own `/wdio/eval`, which names the
 * window and sets the time limit in each request. The engine makes its actions
 * by script, so it uses none of the element commands.
 */
import http from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import {
  BridgeError,
  BridgeTimeoutError,
  FAILING_MS,
  LostAnswerError,
  NotSentError,
  RETRY_PAUSE_MS,
  ScriptRunner,
  type TauriBridgeClient,
} from "./bridge.ts";
import type { BridgeWindowInfo } from "./options.ts";

/** What the engine asks of the app, whatever plugin it has. */
export type PageClient = Pick<
  TauriBridgeClient,
  "name" | "closed" | "listWindows" | "evalJs" | "invoke" | "screenshot" | "emit" | "close"
> & {
  /** After `signal`, no request that was lost is made again. */
  resize(width: number, height: number, signal?: AbortSignal): Promise<void>;
};

/** The page's side can take this much longer to say that the time is over. */
const ANSWER_GRACE_MS = 500;
/** The server itself waits 10 s for the window. */
const SESSION_MS = 11_000;
/** A connection that fails with one of these can work the next time. With `ECONNREFUSED`, the app is gone. */
const PASSING = new Set(["ETIMEDOUT", "ECONNRESET", "ECONNABORTED", "EPIPE"]);

/** The script that answers the server with what `expression` gives, at once unless it is a promise. */
export const answering = (expression: string): string => `((value, done) => {
  const answer = (value) => done({ ok: true, value });
  if (typeof value.then === "function") value.then(answer); else answer(value);
})(${expression}, arguments[arguments.length - 1]);`;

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
    const sent = http.request(url, {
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
  readonly #scripts = new ScriptRunner((expression, timeoutMs) =>
    this.#ask(
      "POST",
      "/wdio/eval",
      {
        script: answering(expression),
        window_label: this.windowLabel,
        timeout_ms: timeoutMs,
        element_refs: false,
      },
      timeoutMs + ANSWER_GRACE_MS,
    ),
  );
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
      const { code, message, syscall } = err as NodeJS.ErrnoException;
      const reason = `${path} got no answer: ${code ?? message}`;
      if (!PASSING.has(code ?? "")) throw new BridgeError(reason);
      throw new (syscall === "connect" ? NotSentError : LostAnswerError)(reason);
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

  /**
   * For a request that does no harm when the app gets it twice: it is made
   * again while its connection fails for a moment. `ScriptRunner` has the scripts.
   */
  async #askAgain(
    method: string,
    path: string,
    body: unknown,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const deadline = performance.now() + timeoutMs;
    let left = timeoutMs;
    let until: number | undefined;
    for (;;) {
      signal?.throwIfAborted();
      try {
        return await this.#ask(method, path, body, left);
      } catch (err) {
        if (!(err instanceof LostAnswerError)) throw err;
        until ??= Math.min(deadline, performance.now() + FAILING_MS);
        await sleep(RETRY_PAUSE_MS);
        if (performance.now() >= until) throw err;
        left = Math.ceil(deadline - performance.now());
      }
    }
  }

  /**
   * On Windows, a session also makes the page behave as if in front. One whose
   * answer was lost stays in the app, where it is only a name in a list.
   */
  async #inSession(signal?: AbortSignal): Promise<string> {
    if (this.#session === null) {
      const { sessionId } = (await this.#askAgain(
        "POST",
        "/session",
        {
          capabilities: {
            alwaysMatch: { "wdio:tauriServiceOptions": { windowLabel: this.windowLabel } },
          },
        },
        SESSION_MS,
        signal,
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

  /** `timeoutMs` is for the whole script, also when it waits. */
  async evalJs(script: string, timeoutMs = 4_500, signal?: AbortSignal): Promise<unknown> {
    return this.#scripts.run(script, timeoutMs, signal);
  }

  /** Invoke a Tauri command from inside the webview. */
  async invoke(
    command: string,
    args: Record<string, unknown> = {},
    timeoutMs = 4_500,
    signal?: AbortSignal,
  ): Promise<unknown> {
    try {
      return await this.evalJs(
        `window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)}, ${JSON.stringify(args)})`,
        timeoutMs,
        signal,
      );
    } catch (err) {
      if (err instanceof BridgeTimeoutError || signal?.aborted) throw err;
      throw new BridgeError(`tauri invoke ${command} failed: ${(err as Error).message}`);
    }
  }

  /**
   * Sets the inner size, as the bridge does. The endpoint takes the size of the
   * whole window, so what Tauri says the frame adds goes on top. Without a
   * window manager, as in Xvfb, the outer size can be the smaller one: then
   * there is no frame.
   */
  async resize(width: number, height: number, signal?: AbortSignal): Promise<void> {
    const rect = `${await this.#inSession(signal)}/window/rect`;
    type Size = { width: number; height: number };
    const outer = (await this.#askAgain("GET", rect, undefined, 4_500, signal)) as Size;
    const [inner, scale] = (await this.evalJs(
      this.#ofWindow("inner_size", "scale_factor"),
      4_500,
      signal,
    )) as [Size, number];
    const frame = (side: "width" | "height") =>
      Math.max(0, outer[side] - Math.round(inner[side] / scale));
    await this.#askAgain(
      "POST",
      rect,
      { width: width + frame("width"), height: height + frame("height") },
      10_000,
      signal,
    );
  }

  /** The visible part of the page, as a PNG. */
  async screenshot(timeoutMs = 10_000): Promise<Uint8Array> {
    const path = `${await this.#inSession()}/screenshot`;
    return Buffer.from((await this.#askAgain("GET", path, undefined, timeoutMs)) as string, "base64");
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
