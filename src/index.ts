import {
  ConfigurationError,
  defineEngine,
  EngineError,
  readPngSize,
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
import { BridgeTimeoutError, LostOutcomeError } from "./bridge.ts";
import { connectPage } from "./connect.ts";
import {
  assertE2eWindow,
  resolveTauriOptions,
  type TauriEngineOptions,
} from "./options.ts";
import { SpawnLifecycle } from "./lifecycle.ts";
import { ManagedApp } from "./managed-app.ts";
import type { BridgeWindowInfo } from "./options.ts";
import { localPorts } from "./teardown.ts";
import type { PageClient } from "./webdriver.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { HIDE_SCRIPT, SHOW_SCRIPT } from "./screenshot.ts";
import {
  parsePressKey,
  performScript,
  SCROLL_HEARD_SOURCE,
  throwIfActionError,
  type PerformPayload,
} from "./perform.ts";
import {
  ENTRY_PENDING_SOURCE,
  ENTRY_SETTLE_SOURCE,
  parseReaderPayload,
  readerScript,
  renderedTextScript,
  stripEmptyForObservation,
} from "./reader.ts";
import { version } from "./version.ts";

/** The address the page was opened at, before the app changed it. */
const OPENED_AT_SCRIPT =
  "(performance.getEntriesByType('navigation')[0] || {}).name || location.href";

const SITE_SCRIPT = "location.protocol + '//' + location.host";

/**
 * Loads the page again at `address`. `replaceState` is refused in a page of
 * another site, and to one that used it too often. There, going to an address
 * with a `#` in the same page loads nothing, and to any other loads it.
 */
const reopenScript = (address: string): string =>
  `(() => { const address = ${JSON.stringify(address)};
  const loadsNothing = address.includes('#') && location.href.split('#')[0] === address.split('#')[0];
  try { history.replaceState(null, '', address); location.reload(); }
  catch (e) { location.replace(address); if (loadsNothing) location.reload(); }
  return 'reloading'; })()`;

/**
 * Storage wipe of `session.reset` and `resetOnStart`, sent with the page's mark.
 * The page keeps running until the next one arrives, and can save its state
 * again meanwhile or as it leaves. These events are its last, and listeners
 * added last run last. All three are needed: Chromium is retiring `unload`.
 * If this reload fails, the mark of the next one ends the wipe.
 */
const CLEAR_STORAGE_SCRIPT = `(() => {
    const mark = window.__e2eTauriPageMark;
    const wipe = () => {
      if (window.__e2eTauriPageMark !== mark) return;
      try { localStorage.clear(); } catch (e) {}
      try { sessionStorage.clear(); } catch (e) {}
    };
    wipe();
    for (const last of ['pagehide', 'visibilitychange', 'unload']) addEventListener(last, wipe);
  })();`;

export type {
  TauriAfterReadyContext,
  TauriAppOptions,
  TauriAppRun,
  TauriCommand,
  TauriEngineMode,
  TauriEngineOptions,
  TauriLaunchOptions,
} from "./options.ts";
export {
  DEFAULT_E2E_BRIDGE_PORT,
  PLUGIN_DEFAULT_PORT,
  resolveTauriOptions,
} from "./options.ts";

/** The fixture this engine contributes: non-UI steps in the app. */
export interface TauriFixture {
  evalJs(script: string): Promise<unknown>;
  invoke(
    command: string,
    args?: Record<string, unknown>,
  ): Promise<unknown>;
  emit(event: string, payload?: unknown): Promise<unknown>;
  /** Sends one key, such as `Tab` or `Escape`, to whatever has the focus. */
  press(key: string): Promise<void>;
  /** Changes the inner size of the window, in CSS pixels. */
  resize(width: number, height: number): Promise<void>;
}

/** Test fixtures a `tauri` target carries beside `screen`/`app`. */
export interface TauriFixtures {
  readonly tauri: TauriFixture;
}

const sleep = (ms: number, signal?: AbortSignal) =>
  delay(ms, undefined, { signal });

/** What bounds a multi-step operation: its cancellation and its deadline. */
interface Bounds {
  readonly signal?: AbortSignal;
  /** Epoch milliseconds; `Infinity` when only the step limits apply. */
  readonly deadline: number;
}

const boundsOf = (context: Partial<OperationContext>): Bounds => ({
  signal: context.signal,
  deadline: Date.now() + (context.timeoutMs ?? Infinity),
});

/** `bounds` with at most `limitMs` left from now. */
const within = (bounds: Bounds, limitMs: number): Bounds => ({
  signal: bounds.signal,
  deadline: Math.min(bounds.deadline, Date.now() + limitMs),
});

/** What bounds a single step. */
type Budget = Partial<Pick<OperationContext, "timeoutMs" | "signal">> | undefined;

/** The rest of an operation, for its next step. */
const leftOf = ({ signal, deadline }: Bounds): Budget => {
  const timeoutMs = deadline - Date.now();
  if (timeoutMs > 0) return { timeoutMs, signal };
  throw new EngineError(
    "OPERATION_TIMEOUT",
    "tauri engine: no time left in the operation budget",
    { retryable: false },
  );
};

const throwIfCancelled = (signal: AbortSignal | undefined): void => {
  if (signal?.aborted) {
    throw new EngineError("CANCELLED", "tauri engine: operation cancelled", {
      retryable: false,
    });
  }
};

/** Run `work` unless cancelled, and stop waiting for it on cancellation. */
const cancellable = async <T>(
  signal: AbortSignal | undefined,
  work: () => Promise<T>,
): Promise<T> => {
  throwIfCancelled(signal);
  if (signal === undefined) return work();
  const aborted = Promise.withResolvers<never>();
  const onAbort = () => aborted.reject(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await Promise.race([aborted.promise, work()]);
  } catch (err) {
    throwIfCancelled(signal);
    throw err;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
};

/** The time of the CLI for one operation, when it gives none. */
const TEST_SCRIPT_MS = 30_000;

/** A call of the test: it has the time of one operation, and ends with the attempt. */
const inTest = async (
  context: EngineFixtureContext,
  run: (timeoutMs: number, signal: AbortSignal) => Promise<unknown>,
): Promise<unknown> => {
  const { timeoutMs, signal } = context.operation();
  return cancellable(signal, () => run(timeoutMs > 0 ? timeoutMs : TEST_SCRIPT_MS, signal));
};

/** A directory that no other run has, two in one millisecond included. */
function newRunDir(projectRoot: string): string {
  const parent = join(projectRoot, ".tmp", "e2e-tauri");
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  mkdirSync(parent, { recursive: true });
  for (let copy = 1; ; copy++) {
    const dir = join(parent, copy === 1 ? stamp : `${stamp}-${copy}`);
    try {
      mkdirSync(dir);
      return dir;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
}

/** How long an aborted `afterReady` has to say what it was waiting for. */
const LAST_WORDS_MS = 100;

/**
 * How long a pointer action waits for the page to hear of a scroll. The frames
 * of a page that shows can be late, and the scroll comes with the frame. A
 * hidden page draws none. In WebKit it hears of the scroll all the same, in a
 * moment. In Chromium only as it shows again, which is not worth the wait.
 */
const SCROLL_HEARD_MS = 3_000;
const HIDDEN_PAGE_MS = 500;
/** A page can move the target again as it hears of a scroll. */
const MAX_SCROLLS = 3;
/** How long pages can take each other's place before one keeps its mark. */
const MARK_MS = 2_000;
/** How long the page has to answer whether it is ready, each time it is asked. */
const READY_ASK_MS = 2_000;
/** How long a field that the page locked in the middle of the typing can stay so. */
const UNLOCKED_MS = 250;
/** How often an element that cannot be reached is asked for again. */
const REACH_MS = 50;
/** What a page that answers at once may need when the computer is busy, if the action has that time. */
const ANSWER_MS = 200;

interface Screenshot {
  /** How many fields and frames were hidden. */
  readonly hidden: number;
  readonly png?: Uint8Array;
}

const secureNodes = ({ states, children }: SemanticNode): number =>
  (children ?? []).reduce((count, node) => count + secureNodes(node), states?.secure ? 1 : 0);

/** Pictures taken while a page keeps changing its password fields. */
const SAFE_TRIES = 3;

const ROOT_REF: NodeRef = { id: "root", revision: "" };

export function tauri(
  options: TauriEngineOptions,
): EngineHandle<TauriFixtures, "tauri"> {
  const resolved = resolveTauriOptions(options);
  let client: PageClient | null = null;
  let lifecycle: SpawnLifecycle | ManagedApp | null = null;
  let warn: (line: string) => void = () => {};
  let artifacts = { dir: "", screenshots: 0 };
  let lastScreenshot: Promise<void> = Promise.resolve();

  const requireClient = (): PageClient => {
    if (client === null || client.closed) {
      throw new EngineError(
        "INVALID_STATE",
        "tauri engine is not initialized (no connection to the app); init must run first",
        { retryable: false },
      );
    }
    return client;
  };

  const evalBounded = async (
    script: string,
    context?: Budget,
    timeoutCode:
      | "ENGINE_FAILURE"
      | "ACTION_MAY_HAVE_COMMITTED"
      | "OPERATION_TIMEOUT" = "ENGINE_FAILURE",
  ): Promise<unknown> => {
    const { timeoutMs, signal } = context ?? {};
    try {
      return await requireClient().evalJs(
        script,
        timeoutMs !== undefined && timeoutMs > 0 && timeoutMs < Infinity ? timeoutMs : 4_500,
        signal,
      );
    } catch (err) {
      if (!(err instanceof BridgeTimeoutError)) throwIfCancelled(signal);
      if (err instanceof EngineError) throw err;
      const message = (err as Error).message;
      // Structured signal only: BridgeTimeoutError is raised solely by
      // the client, when the time is over. A page error that merely says
      // "timeout" is an ENGINE_FAILURE, never a timeout.
      if (err instanceof BridgeTimeoutError) {
        if (timeoutCode === "OPERATION_TIMEOUT") {
          throw new EngineError(
            "OPERATION_TIMEOUT",
            `tauri page read timed out: ${message}`,
            { retryable: false, cause: err },
          );
        }
        if (timeoutCode === "ACTION_MAY_HAVE_COMMITTED") {
          throw new EngineError(
            "ACTION_MAY_HAVE_COMMITTED",
            `tauri page script timed out; the action may already have reached the app: ${message}`,
            { retryable: false, cause: err },
          );
        }
      }
      throw new EngineError(
        "ENGINE_FAILURE",
        `tauri page script failed: ${message}`,
        { retryable: false, cause: err },
      );
    }
  };

  // The newline keeps a trailing `//` comment from eating the parentheses;
  // the inner pair keeps a comma from splitting the expression into arguments.
  const readyExpression = `((value) => value && typeof value.then === "function" ? "a promise" : Boolean(value))((${resolved.ready}\n))`;

  /** One page read of a bounded operation, never sent once its time is up. */
  const evalWithin = (
    script: string,
    bounds: Bounds,
    limitMs = 2_000,
  ): Promise<unknown> =>
    cancellable(bounds.signal, async () => {
      const left = bounds.deadline - Date.now();
      if (left <= 0) throw new Error("no time left in the operation budget");
      return requireClient().evalJs(script, Math.min(limitMs, left), bounds.signal);
    });

  /** `evalWithin`, asked again while a busy page gives no answer. */
  const askPage = async (script: string, operation: Bounds): Promise<unknown> => {
    const bounds = within(operation, resolved.readyTimeoutMs);
    for (;;) {
      try {
        return await evalWithin(script, bounds, 4_500);
      } catch (err) {
        if (!(err instanceof BridgeTimeoutError) || Date.now() >= bounds.deadline) throw err;
      }
    }
  };

  /**
   * The answer to a read. Its request is cut at 4.5 s, the bridge's limit,
   * which a busy page can exceed. A read changes nothing, so it is sent again
   * while the operation has time.
   */
  const readPage = async (script: string, bounds: Bounds): Promise<unknown> => {
    const started = Date.now();
    for (;;) {
      try {
        return await cancellable(bounds.signal, () =>
          evalBounded(script, leftOf(bounds), "OPERATION_TIMEOUT"),
        );
      } catch (err) {
        if (!(err instanceof EngineError) || err.code !== "OPERATION_TIMEOUT") throw err;
        if (Date.now() < bounds.deadline) continue;
        throw new EngineError(
          "OPERATION_TIMEOUT",
          `tauri engine: the page did not answer a read within ${Date.now() - started}ms`,
          { retryable: false, cause: err },
        );
      }
    }
  };

  /** Why the page is not ready. A question that only ran out of time says less than the answer before it. */
  const reasonOf = (err: unknown, isCutShort: boolean, before: string): string => {
    const isOnlyLate = err instanceof BridgeTimeoutError && !(err instanceof LostOutcomeError);
    return isCutShort && before !== "" && isOnlyLate ? before : (err as Error).message;
  };

  /**
   * After a reload, the old page can still answer until navigation commits.
   * Mark it first; a fresh page has no mark and must also satisfy `ready`.
   */
  const waitForFreshPage = async (
    token: string,
    operation: Bounds,
  ): Promise<void> => {
    const started = Date.now();
    const bounds = within(operation, Math.min(resolved.readyTimeoutMs, 30_000));
    let lastError = "";
    while (Date.now() < bounds.deadline) {
      await cancellable(bounds.signal, () => sleep(200, bounds.signal));
      if (Date.now() >= bounds.deadline) break; // The last answer says more.
      const isCutShort = bounds.deadline - Date.now() < READY_ASK_MS;
      try {
        const probe = (await evalWithin(
          `({ ready: ${readyExpression}, mark: window.__e2eTauriPageMark || null })`,
          bounds,
          READY_ASK_MS,
        )) as { ready?: unknown; mark?: unknown } | null;
        if (probe?.ready === true && probe.mark !== token) return;
        lastError = `ready=${String(probe?.ready)} mark=${String(probe?.mark)}`;
      } catch (err) {
        throwIfCancelled(bounds.signal);
        lastError = reasonOf(err, isCutShort, lastError);
      }
    }
    throw new EngineError(
      "INVALID_STATE",
      `tauri engine: fresh page after reload never became ready within ${Math.max(0, bounds.deadline - started)}ms (${lastError || "no response"})`,
      { retryable: false },
    );
  };

  let openedAt = "";
  let site: unknown;

  /**
   * The old page can send itself elsewhere after it was asked to load again, and
   * its own load wins. From there, it is asked once more. An app that always
   * goes from its first address to another stays where it goes.
   *
   * Before that, it loads up to `times`, until a page of the app's site ran
   * `afterMark`.
   */
  const reloadAndWait = async (afterMark: string, bounds: Bounds, times = 1): Promise<void> => {
    for (let time = 1; !(await reloadOnce(afterMark, bounds)) && time < times; time++);
    if ((await whereabouts(OPENED_AT_SCRIPT, bounds)) !== openedAt) await reloadOnce(afterMark, bounds);
  };

  /** Says if a page of the app's site ran `afterMark`. */
  const reloadOnce = async (afterMark: string, bounds: Bounds): Promise<boolean> => {
    const token = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const mark = `window.__e2eTauriPageMark = ${JSON.stringify(token)}; ${afterMark}`;
    const marking = within(bounds, MARK_MS);
    let ran = false;
    // A page that was loading by itself can take the place of the one that was
    // marked, so confirm the mark by reading it back.
    for (;;) {
      const { markedAt, readBack } = await markAndReadBack(mark, bounds);
      ran ||= markedAt === site;
      if (readBack === token) break;
      if (Date.now() >= marking.deadline) {
        throw new EngineError(
          "INVALID_STATE",
          `tauri engine: reload mark was not written (read back ${JSON.stringify(readBack)}), refusing to treat the current page as fresh after reload. The page may be loading again by itself`,
          { retryable: false },
        );
      }
      await cancellable(bounds.signal, () => sleep(50, bounds.signal));
    }
    try {
      // Marked once more: that page can come just now, and is not the fresh one.
      await evalWithin(`(() => { ${mark} return ${reopenScript(openedAt)}; })()`, bounds, 4_500);
    } catch {
      // A reload dispatch can interrupt its own script_result round-trip;
      // the written mark and fresh-page poll decide whether it happened.
      throwIfCancelled(bounds.signal);
    }
    await waitForFreshPage(token, bounds);
    return ran;
  };

  const markAndReadBack = async (
    mark: string,
    bounds: Bounds,
  ): Promise<{ markedAt: unknown; readBack: unknown }> => {
    let doing = "write";
    try {
      const markedAt = await askPage(`${mark} return ${SITE_SCRIPT};`, bounds);
      doing = "read-back";
      return { markedAt, readBack: await askPage("window.__e2eTauriPageMark || null", bounds) };
    } catch (err) {
      throwIfCancelled(bounds.signal);
      throw new EngineError(
        "INVALID_STATE",
        `tauri engine: reload mark ${doing} failed, refusing to treat the current page as fresh after reload: ${(err as Error).message}`,
        { retryable: false, cause: err },
      );
    }
  };

  const whereabouts = async (script: string, bounds: Bounds): Promise<unknown> => {
    try {
      return await askPage(script, bounds);
    } catch (err) {
      throwIfCancelled(bounds.signal);
      throw new EngineError(
        "INVALID_STATE",
        `tauri engine: the page did not say where it is: ${(err as Error).message}`,
        { retryable: false, cause: err },
      );
    }
  };

  /**
   * Storage belongs to a site, and only a page of the app's can clear the app's.
   * The page can be at another site, as to sign in: the load brings it back, and
   * it is asked again. It can go there once more before that, so it is asked
   * three times, and no more: an app can always open at another site.
   */
  const clearAndReload = (bounds: Bounds): Promise<void> =>
    reloadAndWait(`if (${SITE_SCRIPT} === ${JSON.stringify(site)}) ${CLEAR_STORAGE_SCRIPT}`, bounds, 3);

  const waitForReady = async (
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<void> => {
    const bounds = within({ signal, deadline: Infinity }, timeoutMs);
    let lastError = "";
    while (Date.now() < bounds.deadline) {
      const isCutShort = bounds.deadline - Date.now() < READY_ASK_MS;
      try {
        const ready = await evalWithin(readyExpression, bounds, READY_ASK_MS);
        if (ready === true) return;
        lastError = `ready expression returned ${String(ready)}`;
      } catch (err) {
        throwIfCancelled(signal);
        lastError = reasonOf(err, isCutShort, lastError);
      }
      await cancellable(signal, () => sleep(250, signal));
    }
    throw new EngineError(
      "INVALID_STATE",
      `tauri engine: ready expression never became true within ${timeoutMs}ms (${lastError || "no response"})`,
      { retryable: false },
    );
  };

  /**
   * Run the configured `afterReady`, bounded by `readyTimeoutMs` and by what
   * is left of the operation.
   */
  const runAfterReady = async ({ signal, deadline }: Bounds): Promise<void> => {
    const hook = resolved.afterReady;
    if (hook === undefined) return;
    throwIfCancelled(signal);
    const timeoutMs = Math.min(resolved.readyTimeoutMs, deadline - Date.now());
    if (timeoutMs <= 0) {
      throw new EngineError(
        "INVALID_STATE",
        "tauri engine: afterReady did not run: no time left in the operation budget",
        { retryable: false },
      );
    }
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal?.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    const hookDeadline = Date.now() + timeoutMs;
    const left = () => Math.max(1, hookDeadline - Date.now());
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
      controller.signal.addEventListener(
        "abort",
        () => reject(controller.signal.reason),
        { once: true },
      );
    });
    const running = (async () =>
      hook({
        evalJs: async (script) => page().evalJs(script, left(), controller.signal),
        invoke: async (command, args = {}) => page().invoke(command, args, left(), controller.signal),
        signal: controller.signal,
      }))();
    const textOf = (err: unknown) =>
      err instanceof Error ? err.message : String(err);
    try {
      await Promise.race([aborted, running]);
    } catch (err) {
      throwIfCancelled(signal);
      let detail = textOf(err);
      let cause = err;
      if (err === controller.signal.reason) {
        const lastWords = await Promise.race([
          running.then(
            () => undefined,
            (error: unknown) => error,
          ),
          sleep(LAST_WORDS_MS),
        ]);
        throwIfCancelled(signal);
        // What only repeats the abort adds nothing.
        if (
          lastWords != null &&
          lastWords !== err &&
          (lastWords as Error).name !== "AbortError"
        ) {
          detail += `: ${textOf(lastWords)}`;
          cause = lastWords;
        }
      }
      throw new EngineError(
        "INVALID_STATE",
        `tauri engine: afterReady failed: ${detail}`,
        { retryable: false, cause },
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
  const settleEntryTransitions = async (bounds: Bounds): Promise<void> => {
    const ask = (script: string) =>
      cancellable(bounds.signal, () =>
        evalBounded(script, leftOf(bounds), "OPERATION_TIMEOUT"),
      );
    let pending: unknown;
    try {
      pending = await ask(ENTRY_PENDING_SOURCE);
    } catch {
      return;
    }
    if (typeof pending !== "number" || pending <= 0) return;
    try {
      await ask(ENTRY_SETTLE_SOURCE);
    } catch {
      return;
    }
    const deadline = Date.now() + 450;
    while (Date.now() < deadline) {
      await sleep(20);
      let slot: unknown;
      try {
        slot = await ask("globalThis.__e2eTauriEntrySettle || null");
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

  /** `onlyReachable` is for an agent. A test also finds what is behind a dialog. */
  const readSnapshot = async (bounds: Bounds, onlyReachable = false): Promise<SnapshotInternal> => {
    await settleEntryTransitions(bounds);
    const data = await readPage(readerScript(resolved.nodeCap, onlyReachable), bounds);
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

  /**
   * A tree carries the text placed directly in each element, which is what a
   * text query looks for. What a test reads of a match is all it shows.
   * `undefined` when the page is no longer the one of the tree.
   */
  const withRenderedText = async (
    matches: readonly SemanticNode[],
    bounds: Bounds,
  ): Promise<readonly SemanticNode[] | undefined> => {
    if (matches.length === 0) return matches;
    const texts = await readPage(
      renderedTextScript(matches.map(({ ref }) => ref.id)),
      bounds,
    );
    if (!Array.isArray(texts) || texts.includes(false)) return undefined;
    return matches.map((node, index) => {
      const text: unknown = texts[index];
      return typeof text === "string" ? { ...node, text } : node;
    });
  };

  /**
   * Wait until the page has heard of the scroll that `perform` started. A page
   * that draws no frame, as behind a locked screen, does not stop the action.
   * Whether it showed all that time, and drew nothing.
   */
  const waitForScroll = async (operation: Bounds, limitMs: number): Promise<boolean> => {
    const { signal, deadline } = within(operation, limitMs);
    let hiddenFrom = Infinity;
    let wasHidden = false;
    while (Date.now() < Math.min(deadline, hiddenFrom + HIDDEN_PAGE_MS)) {
      await sleep(10);
      const heard = await cancellable(signal, () =>
        evalBounded(SCROLL_HEARD_SOURCE, leftOf(operation), "OPERATION_TIMEOUT"),
      );
      if (heard === true) return false;
      hiddenFrom = heard === "hidden" ? Math.min(hiddenFrom, Date.now()) : Infinity;
      wasHidden ||= heard === "hidden";
    }
    return !wasHidden;
  };

  /**
   * A page can lock a field for a moment while it is typed in, as to check each
   * character. What is left goes in once it is unlocked. One that stays locked,
   * as when a code is complete, takes nothing more.
   */
  const typeRest = async (result: unknown, bounds: Bounds): Promise<void> => {
    let { left } = result as { left?: string };
    let wait = within(bounds, UNLOCKED_MS);
    while (left && Date.now() < wait.deadline) {
      await cancellable(bounds.signal, () => sleep(10));
      const payload: PerformPayload = {
        refId: "root",
        action: { kind: "keyboard-type", text: left, isRest: true } as never,
      };
      const next = await evalBounded(
        performScript(payload),
        leftOf(bounds),
        "ACTION_MAY_HAVE_COMMITTED",
      );
      throwIfActionError(next, ROOT_REF);
      const rest = (next as { left?: string }).left;
      if (rest !== left) wait = within(bounds, UNLOCKED_MS);
      left = rest;
    }
    // Without time for it, the field may have been about to be unlocked.
    if (left) leftOf(bounds);
  };

  const runPerform = async (
    payload: PerformPayload,
    ref: NodeRef,
    context?: OperationContext,
  ): Promise<void> => {
    const bounds = boundsOf(context ?? {});
    const timeMs = context?.timeoutMs ?? TEST_SCRIPT_MS;
    const reach = within(bounds, timeMs);
    let budget: Budget = context;
    let isStill = false;
    let scrolls = 0;
    let why: string | undefined;
    for (;;) {
      const asked = Date.now();
      const result = await evalBounded(
        performScript({ ...payload, scrolled: scrolls === MAX_SCROLLS }),
        budget,
        "ACTION_MAY_HAVE_COMMITTED",
      ).catch((err: EngineError) => {
        if (why === undefined) throw err;
        throw new EngineError(err.code, `${err.message} (the last answer: node ${ref.id} ${why})`, {
          retryable: false,
          cause: err,
        });
      });
      throwIfActionError(result, ref);
      const { scrolled, unreachable } = result as { scrolled?: boolean; unreachable?: string };
      why = unreachable;
      if (unreachable !== undefined) {
        // No question starts without time for its answer, as this page gives it:
        // one that is cut short could not say that nothing was done.
        const answerMs = Math.max(Math.min(ANSWER_MS, timeMs / 4), 2 * (Date.now() - asked));
        const hasTime = () => reach.deadline - Date.now() > answerMs;
        if (hasTime()) await cancellable(bounds.signal, () => sleep(REACH_MS));
        // The sleep of a busy computer can end late.
        if (!hasTime()) {
          throw new EngineError(
            "NOT_ACTIONABLE",
            `${payload.action.kind}: node ${ref.id} ${unreachable}`,
            { retryable: false },
          );
        }
        budget = leftOf(bounds);
        continue;
      }
      if (!scrolled) return typeRest(result, bounds);
      scrolls++;
      isStill = await waitForScroll(bounds, isStill ? HIDDEN_PAGE_MS : SCROLL_HEARD_MS);
      budget = leftOf(bounds);
    }
  };

  /** `png` is left out when a secret field could be in the picture. */
  const takeScreenshot = async (bounds: Bounds): Promise<Screenshot> => {
    // One at a time: the end of one would show what another still hides.
    const before = lastScreenshot;
    const taken = cancellable(bounds.signal, () => before).then(() => hideAndTake(bounds));
    lastScreenshot = taken.then(() => {}, () => {}).then(() => before);
    return taken;
  };

  const hideAndTake = async (bounds: Bounds): Promise<Screenshot> => {
    let hidden = 0;
    for (let tries = 0; tries < SAFE_TRIES; tries++) {
      let png: Uint8Array;
      let safe: unknown;
      try {
        hidden = Number(await evalWithin(HIDE_SCRIPT, bounds, 4_500));
        const left = Math.min(10_000, Math.max(1, bounds.deadline - Date.now()));
        png = await cancellable(bounds.signal, () => requireClient().screenshot(left));
      } finally {
        // Whatever happened, and with no time left too: the test may go on.
        safe = await requireClient().evalJs(SHOW_SCRIPT).catch(() => false);
      }
      if (safe === true) return { hidden, png };
    }
    return { hidden };
  };

  const pressFocused = async (key: string, context?: Budget): Promise<void> => {
    const payload: PerformPayload = {
      refId: "root",
      action: { kind: "keyboard-press" } as never,
      parsedKey: parsePressKey(key),
    };
    const result = await evalBounded(performScript(payload), context, "ACTION_MAY_HAVE_COMMITTED");
    throwIfActionError(result, ROOT_REF);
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
    version,
    spiVersion: 1,
    platform: "tauri",
    workers: 1,
    validateApp(_app, info) {
      // No app URL/command is consumed in either mode: spawn mode starts
      // the configured launch command or app itself; attach mode only reads an
      // app someone else holds open.
      void info;
    },
    async init(info) {
      client?.close();
      client = null;
      const deadline = Date.now() + resolved.readyTimeoutMs;
      let lastError = "";
      let connected: PageClient | null = null;
      while (Date.now() < deadline) {
        throwIfCancelled(info.signal);
        try {
          connected = await connectPage(
            resolved.bridgeHost,
            resolved.bridgePort,
            Math.min(2_000, Math.max(250, deadline - Date.now())),
            resolved.windowLabel,
          );
          break;
        } catch (err) {
          lastError = (err as Error).message;
          await cancellable(info.signal, () => sleep(250, info.signal));
        }
      }
      if (connected === null) {
        throw new EngineError(
          "INVALID_STATE",
          `tauri engine: cannot connect to the app at ${resolved.bridgeHost}:${resolved.bridgePort} within ${resolved.readyTimeoutMs}ms (${lastError}); is the isolated e2e instance running? ${
            resolved.mode === "spawn"
              ? `Spawn mode starts it in prepare (log: ${lifecycle?.logPath ?? "not started"}); a prepare failure is reported before any test runs.`
              : "Attach mode never starts the app: start it before the run."
          }`,
          { retryable: false },
        );
      }
      const page = connected;
      // Identity guard first: the connection is assigned to `client` only
      // after the handshake title proves it is the e2e instance.
      try {
        // A newly opened app can answer before Tauri has created its
        // window, or while it still opens it: then nothing answers for
        // seconds. Retry these two cases; a wrong title is refused
        // immediately.
        const identityDeadline = Date.now() + resolved.readyTimeoutMs;
        for (;;) {
          let windows: BridgeWindowInfo[];
          try {
            windows = await cancellable(info.signal, () =>
              page.listWindows(
                Math.min(2_000, Math.max(250, identityDeadline - Date.now())),
              ),
            );
          } catch (err) {
            if (!(err instanceof BridgeTimeoutError)) throw err;
            if (Date.now() < identityDeadline) continue;
            throw new EngineError(
              "INVALID_STATE",
              `tauri engine: the app did not say which windows it has within ${resolved.readyTimeoutMs}ms; its main thread is busy or stuck`,
              { retryable: false, cause: err },
            );
          }
          if (windows.some((win) => win.label === resolved.windowLabel)) {
            assertE2eWindow(windows, resolved.windowLabel, resolved.expectedTitle);
            break;
          }
          if (Date.now() >= identityDeadline) {
            assertE2eWindow(windows, resolved.windowLabel, resolved.expectedTitle);
          }
          await cancellable(info.signal, () => sleep(250, info.signal));
        }
      } catch (err) {
        connected.close();
        throw err;
      }
      client = connected;
      try {
        await waitForReady(resolved.readyTimeoutMs, info.signal);
        const bounds: Bounds = { signal: info.signal, deadline: Infinity };
        openedAt = String(await whereabouts(OPENED_AT_SCRIPT, bounds));
        site = await whereabouts(SITE_SCRIPT, bounds);
        if (resolved.resetOnStart) await clearAndReload(bounds);
        await runAfterReady(bounds);
      } catch (err) {
        client = null;
        connected.close();
        throw err;
      }
      info.log(
        `tauri ${connected.name} connected at ${resolved.bridgeHost}:${resolved.bridgePort} (window "${resolved.windowLabel}")`,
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
      const { launch, app } = resolved;
      const env: Record<string, string> = {};
      for (const [key, value] of Object.entries(info.env)) {
        if (typeof value === "string") env[key] = value;
      }
      throwIfCancelled(info.signal);
      const runDir = newRunDir(info.projectRoot);
      const shared = {
        env,
        startTimeoutMs: resolved.startTimeoutMs,
        onWarning: (message: string) => warn(message),
      };
      warn = info.log;
      if (app !== undefined) {
        lifecycle = new ManagedApp({
          ...shared,
          app,
          projectRoot: info.projectRoot,
          runDir,
          bridgePort: resolved.bridgePort,
        });
      } else if (launch !== undefined) {
        lifecycle = new SpawnLifecycle({
          ...shared,
          command: launch.command,
          args: launch.args ?? [],
          cwd: resolve(info.projectRoot, launch.cwd ?? ""),
          env: { ...env, ...launch.env },
          logFile: join(runDir, "run.log"),
          ...(launch.readyMarker !== undefined
            ? { readyMarker: launch.readyMarker }
            : {}),
          ports: [
            { host: resolved.bridgeHost, port: resolved.bridgePort },
            ...localPorts(launch.ports),
          ],
        });
      } else {
        throw new EngineError(
          "INVALID_STATE",
          "tauri spawn mode requires a launch command or an app",
          { retryable: false },
        );
      }
      try {
        const started = await lifecycle.start(info.signal);
        info.log(
          `tauri spawn mode: isolated instance up (pid ${started.pid}, log ${started.logPath})`,
        );
      } catch (err) {
        const { message } = err as Error;
        const code = info.signal?.aborted ? "CANCELLED" : "INVALID_STATE";
        throw new EngineError(code, message, {
          retryable: false,
          cause: err instanceof Error ? err : undefined,
        });
      }
    },
    async finish(info) {
      if (resolved.mode === "attach" || lifecycle === null) return;
      warn = info.log;
      await lifecycle.finish({ timeoutMs: info.timeoutMs });
    },
    async observe(context, observeOptions) {
      const bounds = boundsOf(context);
      let snapshot = toSnapshot(await readSnapshot(bounds, true));
      if (observeOptions?.pixels !== true) return snapshot;
      let taken = await takeScreenshot(bounds);
      // The CLI takes fewer hidden fields than the tree has for a picture that
      // may show one. A field can also have left between the two.
      for (let tries = 1; tries < SAFE_TRIES && taken.hidden < secureNodes(snapshot.root); tries++) {
        snapshot = toSnapshot(await readSnapshot(bounds, true));
        taken = await takeScreenshot(bounds);
      }
      const { hidden, png } = taken;
      const size = png && readPngSize(png);
      return {
        ...snapshot,
        maskedRegionCount: hidden,
        ...(png && size
          ? {
              pixels: {
                data: png,
                mediaType: "image/png",
                ...size,
                scale: size.width / snapshot.viewport.width,
              },
            }
          : {}),
      };
    },
    async startAttempt({ artifactsDir }) {
      artifacts = { dir: artifactsDir, screenshots: 0 };
    },
    artifacts: {
      async screenshot(_label, context) {
        const attempt = artifacts; // Another one can have begun when it ends.
        const { png } = await takeScreenshot(boundsOf(context));
        if (png === undefined) {
          throw new EngineError(
            "ENGINE_FAILURE",
            "tauri engine: password fields, or frames of other pages, kept appearing, so no screenshot was kept",
            { retryable: false },
          );
        }
        // The label comes from test code, so it never becomes part of the path.
        const path = join("screenshots", `${String(++attempt.screenshots).padStart(3, "0")}.png`);
        mkdirSync(join(attempt.dir, "screenshots"), { recursive: true });
        writeFileSync(join(attempt.dir, path), png);
        return path;
      },
    },
    async locate(expression, context) {
      // A read that times out throws; an empty array means a completed read.
      const bounds = boundsOf(context);
      for (;;) {
        const internal = await readSnapshot(bounds);
        const matches = resolveExpression(expression, [internal.root]);
        const answer = await withRenderedText(matches, bounds);
        if (answer !== undefined) return answer;
        throwIfCancelled(bounds.signal);
      }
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
      "selectOption",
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
    pointerActions: ["tap", "doubleTap", "secondaryTap", "hover"],
    async performAt(point, { kind }, context) {
      const payload: PerformPayload = { refId: "root", action: { kind } as never, point };
      const result = await evalBounded(performScript(payload), context, "ACTION_MAY_HAVE_COMMITTED");
      throwIfActionError(result, ROOT_REF);
    },
    keyboard: {
      async type(text, keyboardOptions, context) {
        const bounds = boundsOf(context ?? {});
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
        await typeRest(result, bounds);
      },
      press: pressFocused,
    },
    session: {
      async restart(context) {
        const bounds = boundsOf(context);
        await reloadAndWait("", bounds);
        await runAfterReady(bounds);
      },
      async reset(context) {
        const bounds = boundsOf(context);
        await clearAndReload(bounds);
        await runAfterReady(bounds);
      },
    },
    fixtures: {
      tauri: (context: EngineFixtureContext) =>
        context.fixture(
          "tauri",
          {
            evalJs: (script: string) =>
              inTest(context, (timeoutMs, signal) => requireClient().evalJs(script, timeoutMs, signal)),
            invoke: (command: string, args: Record<string, unknown> = {}) =>
              inTest(context, (timeoutMs, signal) => requireClient().invoke(command, args, timeoutMs, signal)),
            emit: async (event: string, payload: unknown = null) =>
              requireClient().emit(event, payload),
            press: async (key: string) => pressFocused(key),
            resize: async (width: number, height: number) =>
              void (await inTest(context, (timeoutMs, signal) =>
                // The CLI says that the time is over, and does not abort its signal.
                requireClient().resize(width, height, AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])),
              )),
          } satisfies TauriFixture,
          {
            evalJs: { kind: "resource" },
            invoke: { kind: "resource" },
            emit: { kind: "resource" },
            press: { kind: "resource" },
            resize: { kind: "resource" },
          },
        ),
    },
  });
}

export default tauri;
export { ConfigurationError };
