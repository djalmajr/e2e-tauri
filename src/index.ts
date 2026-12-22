import {
  ConfigurationError,
  defineEngine,
  EngineError,
  resolveExpression,
} from "e2e/engine";
import type {
  EngineFixtureContext,
  EngineHandle,
  EngineSnapshot,
  LocatorAction,
  NodeRef,
  OperationContext,
  SemanticNode,
} from "e2e/engine";
import { BridgeTimeoutError, TauriBridgeClient } from "./bridge.ts";
import {
  assertE2eWindow,
  resolveTauriOptions,
  type TauriEngineOptions,
} from "./options.ts";
import { SpawnError, SpawnLifecycle } from "./lifecycle.ts";
import { join } from "node:path";
import {
  parsePressKey,
  performScript,
  throwIfActionError,
  type PerformPayload,
} from "./perform.ts";
import {
  ENTRY_PENDING_SOURCE,
  ENTRY_SETTLE_SOURCE,
  parseReaderPayload,
  readerScript,
  stripEmptyForObservation,
} from "./reader.ts";

/** Storage wipe run before the reload of `session.reset` and `resetOnStart`. */
const CLEAR_STORAGE_SCRIPT =
  "try { localStorage.clear(); } catch (e) {} try { sessionStorage.clear(); } catch (e) {}";

export type {
  TauriAfterReadyContext,
  TauriEngineMode,
  TauriEngineOptions,
  TauriLaunchOptions,
} from "./options.ts";
export {
  DEFAULT_E2E_BRIDGE_PORT,
  PLUGIN_DEFAULT_PORT,
  resolveTauriOptions,
} from "./options.ts";

/** The fixture this engine contributes: non-UI steps over the bridge. */
export interface TauriFixture {
  evalJs(script: string): Promise<unknown>;
  invoke(
    command: string,
    args?: Record<string, unknown>,
  ): Promise<unknown>;
  emit(event: string, payload?: unknown): Promise<unknown>;
  /** Changes the inner size of the window, in CSS pixels. */
  resize(width: number, height: number): Promise<void>;
}

/** Test fixtures a `tauri` target carries beside `screen`/`app`. */
export interface TauriFixtures {
  readonly tauri: TauriFixture;
}

const sleep = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));

const ROOT_REF: NodeRef = { id: "root", revision: "" };

export function tauri(
  options: TauriEngineOptions,
): EngineHandle<TauriFixtures, "tauri"> {
  const resolved = resolveTauriOptions(options);
  let client: TauriBridgeClient | null = null;
  let lifecycle: SpawnLifecycle | null = null;

  const requireClient = (): TauriBridgeClient => {
    if (client === null || client.closed) {
      throw new EngineError(
        "INVALID_STATE",
        "tauri engine is not initialized (no bridge connection); init must run first",
        { retryable: false },
      );
    }
    return client;
  };

  const evalBounded = async (
    script: string,
    context?: OperationContext,
    timeoutCode:
      | "ENGINE_FAILURE"
      | "ACTION_MAY_HAVE_COMMITTED"
      | "OPERATION_TIMEOUT" = "ENGINE_FAILURE",
  ): Promise<unknown> => {
    const budget = context?.timeoutMs;
    const timeoutMs =
      budget !== undefined && budget > 0
        ? Math.min(budget, 4_500)
        : 4_500;
    try {
      return await requireClient().evalJs(script, timeoutMs);
    } catch (err) {
      if (err instanceof EngineError) throw err;
      const message = (err as Error).message;
      // Structured signal only: BridgeTimeoutError is raised solely by
      // this client's own timer. A page/bridge error that merely says
      // "timeout" is an ENGINE_FAILURE, never a timeout.
      if (err instanceof BridgeTimeoutError) {
        if (timeoutCode === "OPERATION_TIMEOUT") {
          throw new EngineError(
            "OPERATION_TIMEOUT",
            `tauri bridge read timed out after ${timeoutMs}ms: ${message}`,
            { retryable: false, cause: err },
          );
        }
        if (timeoutCode === "ACTION_MAY_HAVE_COMMITTED") {
          throw new EngineError(
            "ACTION_MAY_HAVE_COMMITTED",
            `tauri bridge execute_js timed out; the action may already have reached the app: ${message}`,
            { retryable: false, cause: err },
          );
        }
      }
      throw new EngineError(
        "ENGINE_FAILURE",
        `tauri bridge execute_js failed: ${message}`,
        { retryable: false, cause: err },
      );
    }
  };

  // The newline keeps a trailing `//` comment from eating the parenthesis.
  const readyExpression = `Boolean(${resolved.ready}\n)`;

  /**
   * After a reload, the old page can still answer until navigation commits.
   * Mark it first; a fresh page has no mark and must also satisfy `ready`.
   */
  const waitForFreshPage = async (token: string): Promise<void> => {
    const timeoutMs = Math.min(resolved.readyTimeoutMs, 30_000);
    const deadline = Date.now() + timeoutMs;
    let lastError = "";
    while (Date.now() < deadline) {
      await sleep(200);
      try {
        const probe = (await requireClient().evalJs(
          `({ ready: ${readyExpression}, mark: window.__e2eTauriPageMark || null })`,
          2_000,
        )) as { ready?: unknown; mark?: unknown } | null;
        if (probe?.ready === true && probe.mark !== token) return;
        lastError = `ready=${String(probe?.ready)} mark=${String(probe?.mark)}`;
      } catch (err) {
        lastError = (err as Error).message;
      }
    }
    throw new EngineError(
      "INVALID_STATE",
      `tauri engine: fresh page after reload never became ready within ${timeoutMs}ms (${lastError || "no response"})`,
      { retryable: false },
    );
  };

  const reloadAndWait = async (prepareScript: string): Promise<void> => {
    const token = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    // The plugin's execute_js does not reliably return the script's
    // completion value, so confirm the mark by reading it back.
    try {
      await requireClient().evalJs(
        `${prepareScript} window.__e2eTauriPageMark = ${JSON.stringify(token)}; 'marked'`,
        2_000,
      );
    } catch (err) {
      throw new EngineError(
        "INVALID_STATE",
        `tauri engine: reload mark write failed, refusing to treat the current page as fresh after reload: ${(err as Error).message}`,
        { retryable: false, cause: err },
      );
    }
    let readBack: unknown;
    try {
      readBack = await requireClient().evalJs(
        "window.__e2eTauriPageMark || null",
        2_000,
      );
    } catch (err) {
      throw new EngineError(
        "INVALID_STATE",
        `tauri engine: reload mark read-back failed, refusing to treat the current page as fresh after reload: ${(err as Error).message}`,
        { retryable: false, cause: err },
      );
    }
    if (readBack !== token) {
      throw new EngineError(
        "INVALID_STATE",
        `tauri engine: reload mark was not written (read back ${JSON.stringify(readBack)}), refusing to treat the current page as fresh after reload`,
        { retryable: false },
      );
    }
    try {
      await evalBounded("location.reload(); 'reloading'");
    } catch {
      // A reload dispatch can interrupt its own script_result round-trip;
      // the written mark and fresh-page poll decide whether it happened.
    }
    await waitForFreshPage(token);
  };

  const waitForReady = async (
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    let lastError = "";
    while (Date.now() < deadline) {
      if (signal?.aborted) {
        throw new EngineError("CANCELLED", "tauri engine wait aborted", {
          retryable: false,
        });
      }
      try {
        const ready = await requireClient().evalJs(readyExpression, 2_000);
        if (ready === true) return;
        lastError = `ready expression returned ${JSON.stringify(ready)}`;
      } catch (err) {
        lastError = (err as Error).message;
      }
      await sleep(250);
    }
    throw new EngineError(
      "INVALID_STATE",
      `tauri engine: ready expression never became true within ${timeoutMs}ms (${lastError || "no response"})`,
      { retryable: false },
    );
  };

  /** Run the configured `afterReady`, bounded by `readyTimeoutMs`. */
  const runAfterReady = async (signal?: AbortSignal): Promise<void> => {
    const hook = resolved.afterReady;
    if (hook === undefined) return;
    const timeoutMs = resolved.readyTimeoutMs;
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal?.reason);
    if (signal?.aborted) onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(
      () => controller.abort(new Error(`did not finish within ${timeoutMs}ms`)),
      timeoutMs,
    );
    // A hook that outlives its deadline must not keep driving the page.
    const page = () => {
      controller.signal.throwIfAborted();
      return requireClient();
    };
    const aborted = new Promise<never>((_, reject) => {
      const fail = () => reject(controller.signal.reason);
      if (controller.signal.aborted) fail();
      else controller.signal.addEventListener("abort", fail, { once: true });
    });
    try {
      await Promise.race([
        aborted,
        (async () =>
          hook({
            evalJs: async (script) => page().evalJs(script),
            invoke: async (command, args = {}) => page().invoke(command, args),
            signal: controller.signal,
          }))(),
      ]);
    } catch (err) {
      if (signal?.aborted) {
        throw new EngineError("CANCELLED", "tauri engine afterReady aborted", {
          retryable: false,
        });
      }
      throw new EngineError(
        "INVALID_STATE",
        `tauri engine: afterReady failed: ${err instanceof Error ? err.message : String(err)}`,
        { retryable: false, cause: err },
      );
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  };

  interface SnapshotInternal {
    root: SemanticNode;
    children: SemanticNode[];
    carry: { truncated: boolean; viewport: { width: number; height: number }; location: string };
  }

  /** Settle entry transitions before an observation reads the page. */
  const settleEntryTransitions = async (
    context?: OperationContext,
  ): Promise<void> => {
    let pending: unknown;
    try {
      pending = await evalBounded(ENTRY_PENDING_SOURCE, context, "OPERATION_TIMEOUT");
    } catch {
      return;
    }
    if (typeof pending !== "number" || pending <= 0) return;
    try {
      await evalBounded(ENTRY_SETTLE_SOURCE, context, "OPERATION_TIMEOUT");
    } catch {
      return;
    }
    const deadline = Date.now() + 450;
    while (Date.now() < deadline) {
      await sleep(20);
      let slot: unknown;
      try {
        slot = await evalBounded(
          "globalThis.__e2eTauriEntrySettle || null",
          context,
          "OPERATION_TIMEOUT",
        );
      } catch {
        return;
      }
      if (
        slot === null ||
        typeof slot !== "object" ||
        (slot as { done?: unknown }).done === true
      ) {
        return;
      }
    }
  };

  const readSnapshot = async (
    context?: OperationContext,
  ): Promise<SnapshotInternal> => {
    await settleEntryTransitions(context);
    const data = await evalBounded(
      readerScript(resolved.nodeCap),
      context,
      "OPERATION_TIMEOUT",
    );
    const payload = parseReaderPayload(data);
    const root: SemanticNode = {
      ref: { id: "root", revision: "" },
      role: "window",
      children: payload.nodes,
    };
    return {
      root,
      children: payload.nodes,
      carry: {
        truncated: payload.truncated,
        viewport: payload.viewport,
        location: payload.title || payload.url,
      },
    };
  };

  const runPerform = async (
    payload: PerformPayload,
    ref: NodeRef,
    context?: OperationContext,
  ): Promise<void> => {
    const result = await evalBounded(
      performScript(payload),
      context,
      "ACTION_MAY_HAVE_COMMITTED",
    );
    throwIfActionError(result, ref);
  };

  const toSnapshot = (internal: SnapshotInternal): EngineSnapshot => ({
    ...(internal.carry.location
      ? { location: internal.carry.location }
      : {}),
    root: {
      ref: internal.root.ref,
      role: "window",
      children: internal.root.children
        ? stripEmptyForObservation(internal.root.children)
        : [],
    },
    viewport: internal.carry.viewport,
    ...(internal.carry.truncated ? { truncated: true } : {}),
  });

  return defineEngine<TauriFixtures, "tauri">({
    name: "tauri",
    version: "0.1.0",
    spiVersion: 1,
    platform: "tauri",
    workers: 1,
    validateApp(_app, info) {
      // No app URL/command is consumed in either mode: spawn mode starts
      // the configured launch command itself; attach mode only reads a
      // bridge belonging to an externally held instance.
      void info;
    },
    async init(info) {
      client?.close();
      client = null;
      const deadline = Date.now() + resolved.readyTimeoutMs;
      let lastError = "";
      let connected: TauriBridgeClient | null = null;
      while (Date.now() < deadline) {
        if (info.signal.aborted) {
          throw new EngineError(
            "CANCELLED",
            "tauri engine init aborted before connecting to the bridge",
            { retryable: false },
          );
        }
        try {
          connected = await TauriBridgeClient.connect(
            resolved.bridgeHost,
            resolved.bridgePort,
            Math.min(2_000, Math.max(250, deadline - Date.now())),
          );
          break;
        } catch (err) {
          lastError = (err as Error).message;
          await sleep(250);
        }
      }
      if (connected === null) {
        throw new EngineError(
          "INVALID_STATE",
          `tauri engine: cannot connect to the bridge at ${resolved.bridgeHost}:${resolved.bridgePort} within ${resolved.readyTimeoutMs}ms (${lastError}); is the isolated e2e instance running? ${
            resolved.mode === "spawn"
              ? `Spawn mode starts it in prepare (log: ${lifecycle?.logPath ?? "not started"}); a prepare failure is reported before any test runs.`
              : "Attach mode never starts the app: start it before the run."
          }`,
          { retryable: false },
        );
      }
      // Identity guard first: the bridge is assigned to `client` only
      // after the handshake title proves it is the e2e instance.
      try {
        // A newly opened bridge can answer before Tauri has created its
        // window. Retry only the missing-window case; a wrong title is
        // refused immediately.
        const identityDeadline = Date.now() + resolved.readyTimeoutMs;
        for (;;) {
          const windows = await connected.listWindows();
          if (windows.some((win) => win.label === resolved.windowLabel)) {
            assertE2eWindow(windows, resolved.windowLabel, resolved.expectedTitle);
            break;
          }
          if (Date.now() >= identityDeadline) {
            assertE2eWindow(windows, resolved.windowLabel, resolved.expectedTitle);
          }
          await sleep(250);
        }
      } catch (err) {
        connected.close();
        throw err;
      }
      client = connected;
      try {
        await waitForReady(resolved.readyTimeoutMs, info.signal);
        if (resolved.resetOnStart) await reloadAndWait(CLEAR_STORAGE_SCRIPT);
        await runAfterReady(info.signal);
      } catch (err) {
        client = null;
        connected.close();
        throw err;
      }
      info.log(
        `tauri bridge connected at ${resolved.bridgeHost}:${resolved.bridgePort} (window "${resolved.windowLabel}")`,
      );
    },
    async dispose() {
      client?.close();
      client = null;
    },
    async prepare(info) {
      // Attach mode never spawns or signals a process.
      if (resolved.mode === "attach") return;
      if (info.slots === 0) return;
      const launch = resolved.launch;
      if (launch === undefined) {
        throw new EngineError(
          "INVALID_STATE",
          "tauri spawn mode requires a launch command",
          { retryable: false },
        );
      }
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const env: Record<string, string> = {};
      for (const [key, value] of Object.entries(info.env)) {
        if (typeof value === "string") env[key] = value;
      }
      lifecycle = new SpawnLifecycle({
        command: launch.command,
        args: launch.args ?? [],
        cwd: launch.cwd ?? info.projectRoot,
        env: { ...env, ...(launch.env ?? {}) },
        logFile: join(
          info.projectRoot,
          ".tmp",
          "e2e-tauri",
          stamp,
          "run.log",
        ),
        ...(launch.readyMarker !== undefined
          ? { readyMarker: launch.readyMarker }
          : {}),
        startTimeoutMs: resolved.startTimeoutMs,
        ports: [
          { host: resolved.bridgeHost, port: resolved.bridgePort },
          ...(launch.ports ?? []).map((port) => ({ host: "127.0.0.1", port })),
        ],
      });
      try {
        const started = await lifecycle.start();
        info.log(
          `tauri spawn mode: isolated instance up (pid ${started.pid}, log ${started.logPath})`,
        );
      } catch (err) {
        const message =
          err instanceof SpawnError
            ? err.message
            : (err as Error).message;
        throw new EngineError("INVALID_STATE", message, {
          retryable: false,
          cause: err instanceof Error ? err : undefined,
        });
      }
    },
    async finish() {
      if (resolved.mode === "attach" || lifecycle === null) return;
      await lifecycle.finish();
    },
    async observe(context) {
      const internal = await readSnapshot(context);
      return toSnapshot(internal);
    },
    async locate(expression, context) {
      // A read that times out throws; an empty array means a completed read.
      const internal = await readSnapshot(context);
      return resolveExpression(expression, [internal.root]);
    },
    actions: [
      "tap",
      "doubleTap",
      "secondaryTap",
      "fill",
      "clear",
      "press",
      "focus",
      "hover",
      "scrollIntoView",
      "swipe",
    ],
    async perform(ref, action: LocatorAction, context) {
      if (action.kind === "fill" && action.sensitive) {
        throw new EngineError(
          "UNSUPPORTED_CAPABILITY",
          "tauri engine: sensitive (secret) fill is not supported",
          { retryable: false },
        );
      }
      const payload: PerformPayload =
        action.kind === "press"
          ? { refId: ref.id, action, parsedKey: parsePressKey(action.key) }
          : { refId: ref.id, action };
      await runPerform(payload, ref, context);
    },
    keyboard: {
      async type(text, keyboardOptions, context) {
        const payload: PerformPayload = {
          refId: "root",
          action: {
            kind: "keyboard-type",
            text,
            replace: keyboardOptions.replace,
          } as never,
        };
        const result = await evalBounded(performScript(payload), context, "ACTION_MAY_HAVE_COMMITTED");
        throwIfActionError(result, ROOT_REF);
      },
      async press(key, context) {
        const parsed = parsePressKey(key);
        const payload: PerformPayload = {
          refId: "root",
          action: { kind: "keyboard-press" } as never,
          parsedKey: parsed,
        };
        const result = await evalBounded(performScript(payload), context, "ACTION_MAY_HAVE_COMMITTED");
        throwIfActionError(result, ROOT_REF);
      },
    },
    session: {
      async restart() {
        await reloadAndWait("");
        await runAfterReady();
      },
      async reset() {
        await reloadAndWait(CLEAR_STORAGE_SCRIPT);
        await runAfterReady();
      },
    },
    fixtures: {
      tauri: (context: EngineFixtureContext) =>
        context.fixture(
          "tauri",
          {
            evalJs: async (script: string) => {
              return requireClient().evalJs(script);
            },
            invoke: async (
              command: string,
              args: Record<string, unknown> = {},
            ) => requireClient().invoke(command, args),
            emit: async (event: string, payload: unknown = null) =>
              requireClient().emit(event, payload),
            resize: async (width: number, height: number) => {
              await requireClient().send("resize_window", { width, height, logical: true });
            },
          } satisfies TauriFixture,
          {
            evalJs: { kind: "resource" },
            invoke: { kind: "resource" },
            emit: { kind: "resource" },
            resize: { kind: "resource" },
          },
        ),
    },
  });
}

export default tauri;
export { ConfigurationError };
