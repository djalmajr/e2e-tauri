/**
 * Minimal WebSocket client for `tauri-plugin-mcp-bridge` (0.13.x):
 * requests `{id, command, args}`, responses `{id, success, data|error}`. Connect performs a `list_windows`
 * handshake so a non-bridge socket on the port does not pass.
 *
 * The plugin's Linux `execute_js` path times out server-side at 5s, so a
 * request of a script ends at 4.5s. A script that takes longer is asked for its
 * outcome in requests of its own.
 */
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { BridgeWindowInfo } from "./options.ts";
import { type Outcome, outcomeScript, startScript, syntaxError } from "./script.ts";

export interface BridgeWindowList {
  readonly windows: BridgeWindowInfo[];
}

interface PendingRequest {
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

export class BridgeError extends Error {}

/**
 * Raised only when the time is over, or when a script started, or may have, and its outcome
 * is not known — a structured signal, distinct from a page/bridge error whose text merely mentions
 * a timeout. Callers classify `instanceof BridgeTimeoutError`, never
 * the message wording.
 */
export class BridgeTimeoutError extends BridgeError {}

/** The outcome will not come, and it is known why: another page loaded, or the connection failed. */
export class LostOutcomeError extends BridgeTimeoutError {}

/**
 * The connection failed after the request was sent, and the app may still be
 * there. Nobody knows if the request arrived.
 */
export class LostAnswerError extends BridgeError {}

/** The same, before the connection opened: nothing was sent. */
export class NotSentError extends LostAnswerError {}

/** The longest request. A page that is busy for longer gives no answer. */
const REQUEST_MS = 4_500;
/** How long the requests for outcomes wait in the page, all together. */
const OUTCOME_WAIT_MS = 500;
/** Before a request is made again, when the connection failed. */
export const RETRY_PAUSE_MS = 100;
/** A connection that keeps failing for longer than this will not come back. */
export const FAILING_MS = 3_000;

/** Runs scripts in the page, once each, through the requests of a client. */
export class ScriptRunner {
  readonly #ask: (expression: string, timeoutMs: number) => Promise<unknown>;
  /** Scripts that have started. */
  #waiting = 0;

  /** `ask` gives the value of an expression, a promise's too. */
  constructor(ask: (expression: string, timeoutMs: number) => Promise<unknown>) {
    this.#ask = ask;
  }

  async run(script: string, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted();
    if (typeof script !== "string") {
      throw new BridgeError(`evalJs takes the text of a script, got a value of type ${typeof script}`);
    }
    const problem = syntaxError(script);
    if (problem !== undefined) throw new BridgeError(problem);
    const from = performance.now();
    const deadline = from + timeoutMs;
    const id = randomUUID();
    let outcome: Outcome | null | undefined;
    /** Why nobody knows if the script started. */
    let doubt: string | undefined;
    while (outcome === undefined) {
      const left = Math.max(1, Math.ceil(deadline - performance.now()));
      try {
        outcome = (await this.#ask(startScript(script, id), Math.min(left, REQUEST_MS))) as Outcome | null;
      } catch (err) {
        if (err instanceof BridgeTimeoutError) throw err;
        const { message } = err as Error;
        if (err instanceof NotSentError) {
          await sleep(RETRY_PAUSE_MS);
          signal?.throwIfAborted();
          // Nothing was sent, so it can be sent, but never when its time is over.
          if (performance.now() < Math.min(deadline, from + FAILING_MS)) continue;
        }
        if (err instanceof NotSentError || !(err instanceof LostAnswerError)) {
          throw new BridgeError(`script failed: ${message}`);
        }
        // The page knows if it ran.
        doubt = message;
        outcome = { pending: true };
      }
    }
    if (outcome && "pending" in outcome) {
      this.#waiting++;
      try {
        outcome = await this.#outcomeOf(id, deadline, timeoutMs, signal, doubt);
      } finally {
        this.#waiting--;
      }
    }
    if (outcome && "json" in outcome) return JSON.parse(outcome.json);
    throw new BridgeError(`script failed: ${outcome && "failed" in outcome ? outcome.failed : "no outcome"}`);
  }

  /** It has started: without its outcome, nobody knows what it did. */
  async #outcomeOf(
    id: string,
    deadline: number,
    timeoutMs: number,
    signal: AbortSignal | undefined,
    doubt: string | undefined,
  ): Promise<Outcome> {
    const unknown = (reason: string, Kind = BridgeTimeoutError) =>
      new Kind(`the script ${doubt === undefined ? "started" : "may have started"}, and gave no answer${reason}`);
    /** The connection fails since then, and why. */
    let failing = doubt === undefined ? undefined : { since: performance.now(), why: doubt };
    for (;;) {
      signal?.throwIfAborted();
      const left = Math.ceil(deadline - performance.now());
      if (left <= 0) {
        const late = ` within ${timeoutMs}ms`;
        throw failing ? unknown(`${late}: ${failing.why}`, LostOutcomeError) : unknown(late);
      }
      // The bridge takes one script at a time: many that wait share the time.
      const waitMs = Math.min(left, Math.ceil(OUTCOME_WAIT_MS / this.#waiting));
      let outcome: Outcome | null;
      try {
        outcome = (await this.#ask(outcomeScript(id, waitMs), Math.min(left, REQUEST_MS))) as Outcome | null;
      } catch (err) {
        if (err instanceof BridgeTimeoutError) {
          // The page was busy, and can be asked again. The connection works.
          failing = undefined;
          continue;
        }
        const { message } = err as Error;
        failing = { since: failing?.since ?? performance.now(), why: message };
        if (!(err instanceof LostAnswerError) || performance.now() - failing.since > FAILING_MS) {
          throw unknown(`: ${message}`, LostOutcomeError);
        }
        await sleep(RETRY_PAUSE_MS);
        continue;
      }
      if (outcome && "pending" in outcome) {
        // So it started, and the connection works.
        doubt = failing = undefined;
        continue;
      }
      if (outcome === null || "lost" in outcome) {
        // Not in this page. It did not arrive, or it did in the page before.
        throw unknown(doubt === undefined ? ": another page loaded" : `: ${doubt}`, LostOutcomeError);
      }
      return outcome;
    }
  }
}

export class TauriBridgeClient {
  /** For messages. */
  readonly name: string = "bridge";
  /** The window every command acts on. */
  readonly windowLabel: string;
  readonly #ws: WebSocket;
  readonly #pending = new Map<string, PendingRequest>();
  readonly #scripts = new ScriptRunner((expression, timeoutMs) => this.#execute(expression, timeoutMs));
  #counter = 0;
  #closed = false;

  private constructor(ws: WebSocket, windowLabel: string) {
    this.#ws = ws;
    this.windowLabel = windowLabel;
    ws.addEventListener("message", (event: MessageEvent) => {
      const raw = typeof event.data === "string" ? event.data : "";
      let parsed: {
        id?: string;
        success?: boolean;
        data?: unknown;
        error?: string;
      };
      try {
        parsed = JSON.parse(raw) as typeof parsed;
      } catch {
        return;
      }
      if (typeof parsed.id !== "string") return; // broadcast, not a response
      const req = this.#pending.get(parsed.id);
      if (req === undefined) return;
      this.#pending.delete(parsed.id);
      if (req.timer !== undefined) clearTimeout(req.timer);
      if (parsed.success === true) req.resolve(parsed.data);
      else
        req.reject(
          new BridgeError(parsed.error ?? "unknown bridge error"),
        );
    });
    const failAll = (message: string) => {
      for (const [id, req] of this.#pending) {
        this.#pending.delete(id);
        if (req.timer !== undefined) clearTimeout(req.timer);
        req.reject(new BridgeError(message));
      }
    };
    ws.addEventListener("error", () => {
      if (!this.#closed) failAll("bridge WebSocket error");
    });
    ws.addEventListener("close", () => {
      this.#closed = true;
      failAll("bridge WebSocket closed");
    });
  }

  static async connect(
    host: string,
    port: number,
    handshakeTimeoutMs: number,
    windowLabel = "main",
  ): Promise<TauriBridgeClient> {
    const url = `ws://${host}:${port}`;
    const ws = new WebSocket(url);
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          try {
            ws.close();
          } catch {
            // already closing
          }
          reject(
            new BridgeTimeoutError(
              `timeout connecting to bridge at ${url} (${handshakeTimeoutMs}ms)`,
            ),
          );
        }, handshakeTimeoutMs);
        ws.addEventListener("open", () => {
          clearTimeout(timer);
          resolve();
        }, { once: true });
        ws.addEventListener("error", () => {
          clearTimeout(timer);
          reject(new BridgeError(`WebSocket error connecting to ${url}`));
        }, { once: true });
      });
    } catch (err) {
      throw err instanceof BridgeError
        ? err
        : new BridgeError(
            `cannot connect to bridge at ${url}: ${(err as Error).message}`,
          );
    }
    const client = new TauriBridgeClient(ws, windowLabel);
    try {
      const windows = await client.send(
        "list_windows",
        {},
        handshakeTimeoutMs,
      );
      client.lastWindows = normalizeWindows(windows);
    } catch (err) {
      client.close();
      throw new BridgeError(
        `${url} accepted a WebSocket but failed the list_windows handshake (not the MCP bridge?): ${(err as Error).message}`,
      );
    }
    return client;
  }

  lastWindows: BridgeWindowInfo[] = [];

  get closed(): boolean {
    return this.#closed;
  }

  async send(
    command: string,
    args: Record<string, unknown> = {},
    timeoutMs = 4_500,
  ): Promise<unknown> {
    if (this.#closed) throw new BridgeError("bridge client is closed");
    const id = `req-${++this.#counter}`;
    return new Promise<unknown>((resolve, reject) => {
      const req: PendingRequest = { resolve, reject };
      req.timer = setTimeout(() => {
        if (this.#pending.delete(id)) {
          reject(
            new BridgeTimeoutError(
              `bridge timeout after ${timeoutMs}ms waiting for "${command}"`,
            ),
          );
        }
      }, timeoutMs);
      // Do not let a pending request timer pin a short-lived test process.
      (req.timer as { unref?: () => void }).unref?.();
      this.#pending.set(id, req);
      try {
        this.#ws.send(JSON.stringify({ id, command, args }));
      } catch (err) {
        if (req.timer !== undefined) clearTimeout(req.timer);
        this.#pending.delete(id);
        reject(err as Error);
      }
    });
  }

  async listWindows(
    timeoutMs = 4_500,
  ): Promise<BridgeWindowInfo[]> {
    const windows = normalizeWindows(
      await this.send("list_windows", {}, timeoutMs),
    );
    this.lastWindows = windows;
    return windows;
  }

  /** `timeoutMs` is for the whole script, also when it waits. */
  async evalJs(script: string, timeoutMs = 4_500, signal?: AbortSignal): Promise<unknown> {
    return this.#scripts.run(script, timeoutMs, signal);
  }

  /**
   * The value of an expression; maps the plugin's `{__mcp_error__}` sentinel to
   * a throw. The plugin gives the value only of a script that is one call.
   */
  async #execute(expression: string, timeoutMs: number): Promise<unknown> {
    const result = await this.send(
      "execute_js",
      { script: `(() => { return ${expression}; })()`, windowLabel: this.windowLabel },
      timeoutMs,
    );
    if (
      result !== null &&
      typeof result === "object" &&
      "__mcp_error__" in result
    ) {
      throw new BridgeError(
        `execute_js failed: ${String((result as { __mcp_error__: unknown }).__mcp_error__)}`,
      );
    }
    return result;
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
      throw new BridgeError(
        `tauri invoke ${command} failed: ${(err as Error).message}`,
      );
    }
  }

  /** Sets the size of the page, in CSS pixels. */
  async resize(width: number, height: number): Promise<void> {
    await this.send("resize_window", {
      width,
      height,
      logical: true,
      windowId: this.windowLabel,
    });
  }

  /** The visible part of the page, as a PNG. */
  async screenshot(timeoutMs = 10_000): Promise<Uint8Array> {
    const { dataUrl } = (await this.send(
      "capture_native_screenshot",
      { format: "png", windowLabel: this.windowLabel },
      timeoutMs,
    )) as { dataUrl: string };
    return Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64");
  }

  async emit(
    eventName: string,
    payload: unknown = null,
    timeoutMs = 4_500,
  ): Promise<unknown> {
    return this.send(
      "invoke_tauri",
      {
        command: "plugin:mcp-bridge|emit_event",
        args: { eventName, payload },
      },
      timeoutMs,
    );
  }

  close(): void {
    this.#closed = true;
    try {
      this.#ws.close();
    } catch {
      // already closed
    }
  }
}

export function normalizeWindows(data: unknown): BridgeWindowInfo[] {
  if (!Array.isArray(data)) return [];
  return data.filter(
    (w): w is BridgeWindowInfo =>
      w !== null && typeof w === "object",
  );
}
