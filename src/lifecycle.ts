/**
 * Spawn-mode lifecycle for the isolated e2e instance.
 *
 * The configured launch command owns port refusal, isolation env and the
 * teardown of its own process tree. Spawn mode waits for its readiness marker
 * on stdout/stderr; the engine's identity guard and `ready` expression in
 * `init` are the second stage.
 *
 * Only the spawned child is ever signalled, and only before its `exit` event:
 * until then Node has not reaped it, so its PID cannot belong to anyone else.
 * `exit` alone marks the end of the child. `close` also waits for every
 * descendant that inherited the output, so it only gets a short grace period
 * to complete the log.
 *
 * `finish` sends SIGTERM (the command's own trap tears down its tree),
 * escalates to SIGKILL, then verifies the configured ports are free. It
 * rejects when the child survives, or when a port of an instance that became
 * ready is still in use: the app may have outlived its command. A repeated
 * call returns the first outcome.
 *
 * If the runner is interrupted after the spawn, process hooks signal the
 * child (on SIGINT/SIGTERM/exit). They stay until the child's exit is proved.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, mkdirSync, type WriteStream } from "node:fs";
import { connect, type Socket } from "node:net";
import { dirname } from "node:path";
import { StringDecoder } from "node:string_decoder";

/** Text a launch command prints when the app is up, unless configured. */
export const DEFAULT_READY_MARKER = "E2E_TAURI_READY";

export interface LifecyclePort {
  readonly host: string;
  readonly port: number;
}

/** Minimal subset of `process` the interrupt hooks need (fakeable in tests). */
export interface ProcessHookTarget {
  on(event: string, listener: () => void): unknown;
  off?(event: string, listener: () => void): unknown;
  removeListener?(event: string, listener: () => void): unknown;
}

export interface SpawnLifecycleOptions {
  /** Executable to spawn (production: `bash`). */
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  /** Extra env for the child, on top of the inherited environment. */
  readonly env?: Readonly<Record<string, string>>;
  /** Full path of the log file the child's stdout+stderr are appended to. */
  readonly logFile: string;
  /** Substring that marks readiness on the child's output. */
  readonly readyMarker?: string;
  /** Bound for the readiness wait (first Rust build is slow). */
  readonly startTimeoutMs?: number;
  /** Bound for each termination-signal wait in `finish` and start timeout. */
  readonly finishTimeoutMs?: number;
  /** Ports verified free after the child exits. */
  readonly ports?: readonly LifecyclePort[];
  /** Bound for the post-exit port-free poll. */
  readonly portFreeTimeoutMs?: number;
  readonly processRef?: ProcessHookTarget;
  /** Told about leftovers that do not fail `finish`; also written to the log. */
  readonly onWarning?: (message: string) => void;
}

export class SpawnError extends Error {}

/** True when a TCP connect to host:port is refused (nothing listening). */
export function isPortFree(
  host: string,
  port: number,
  timeoutMs = 500,
): Promise<boolean> {
  return new Promise((resolve) => {
    const socket: Socket = connect({ host, port });
    let settled = false;
    const done = (free: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(free);
    };
    socket.once("connect", () => done(false));
    socket.once("error", () => done(true));
    socket.setTimeout(timeoutMs, () => done(false));
  });
}

const sleep = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** Characters of output kept for error messages and for the marker search. */
const TAIL_LIMIT = 8_000;
/** How long the output may stay open after the child's own exit. */
const OUTPUT_GRACE_MS = 500;
/** Part of a `finish` budget left for the output grace period and overhead. */
const FINISH_MARGIN_MS = 1_000;
const MIN_STEP_MS = 100;

/** Whether `promise` settles within `ms`; leaves no timer behind. */
async function settlesWithin(
  promise: Promise<unknown>,
  ms: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

interface ExitInfo {
  readonly code: number | null;
  readonly signal: string | null;
}

interface FinishBounds {
  readonly termMs: number;
  readonly killMs: number;
  readonly portsMs: number;
}

export class SpawnLifecycle {
  readonly #options: Required<Omit<SpawnLifecycleOptions, "cwd">> & {
    readonly cwd?: string;
  };

  /** Null until a process really exists. */
  #child: ChildProcess | null = null;
  #logStream: WriteStream | null = null;
  #logClosed: Promise<void> | null = null;
  #tail = "";
  /** The readiness marker was seen: the instance (and its ports) were ours. */
  #ready = false;
  #exitInfo: ExitInfo | null = null;
  #outputClosed = false;
  readonly #exit = Promise.withResolvers<void>();
  readonly #close = Promise.withResolvers<void>();
  #hooks: ReadonlyMap<string, () => void> | null = null;
  #startResult: Promise<{ pid: number; logPath: string }> | null = null;
  #finishResult: Promise<void> | null = null;

  constructor(options: SpawnLifecycleOptions) {
    this.#options = {
      command: options.command,
      args: options.args ?? [],
      cwd: options.cwd,
      env: options.env ?? {},
      logFile: options.logFile,
      readyMarker: options.readyMarker ?? DEFAULT_READY_MARKER,
      startTimeoutMs: options.startTimeoutMs ?? 600_000,
      finishTimeoutMs: options.finishTimeoutMs ?? 30_000,
      ports: options.ports ?? [],
      portFreeTimeoutMs: options.portFreeTimeoutMs ?? 5_000,
      processRef: options.processRef ?? process,
      onWarning: options.onWarning ?? (() => {}),
    };
  }

  /** PID of the spawned child (kept after exit/finish for reporting). */
  get pid(): number | null {
    return this.#child?.pid ?? null;
  }

  get logPath(): string {
    return this.#options.logFile;
  }

  get exited(): boolean {
    return this.#exitInfo !== null;
  }

  /**
   * Spawn the child and wait for the readiness marker. A failure carries
   * its reason, the log path and the output tail. On timeout or abort the
   * child is terminated first. A repeated call returns the first outcome.
   */
  start(signal?: AbortSignal): Promise<{ pid: number; logPath: string }> {
    this.#startResult ??= this.#start(signal);
    return this.#startResult;
  }

  async #start(
    signal?: AbortSignal,
  ): Promise<{ pid: number; logPath: string }> {
    const opts = this.#options;
    if (signal?.aborted) {
      throw new SpawnError("tauri spawn: cancelled before the command started");
    }
    mkdirSync(dirname(opts.logFile), { recursive: true });
    const logStream = createWriteStream(opts.logFile, { flags: "w" });
    this.#logStream = logStream;
    this.#logClosed = new Promise<void>((resolve) => {
      logStream.once("close", resolve);
    });
    logStream.on("error", (err) => this.#appendTail(`\n${err.message}`));

    const failed = Promise.withResolvers<Error>();
    const marker = Promise.withResolvers<void>();
    let child: ChildProcess;
    try {
      child = spawn(opts.command, [...opts.args], {
        cwd: opts.cwd,
        env: { ...process.env, ...opts.env },
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      // Some system errors are thrown instead of emitted.
      throw await this.#spawnFailure(err as Error);
    }
    // Stays attached: a failed `kill` is also reported as an `error` event.
    child.on("error", (err) => {
      if (child.pid === undefined) failed.resolve(err);
    });
    child.once("exit", (code, exitSignal) => {
      this.#exitInfo = { code, signal: exitSignal };
      this.#exit.resolve();
    });
    child.once("close", () => {
      this.#outputClosed = true;
      this.#close.resolve();
    });
    this.#watchOutput(child.stdout, marker.resolve);
    this.#watchOutput(child.stderr, marker.resolve);
    if (child.pid === undefined) {
      throw await this.#spawnFailure(await failed.promise);
    }
    this.#child = child;
    this.#registerInterruptHooks();

    const cancelled = Promise.withResolvers<void>();
    const onAbort = () => cancelled.resolve();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const settled = await settlesWithin(
        Promise.race([marker.promise, this.#exit.promise, cancelled.promise]),
        opts.startTimeoutMs,
      );
      // The marker can still sit in the pipe when `exit` arrives.
      if (settled && !this.#ready && !signal?.aborted) {
        await settlesWithin(
          Promise.race([marker.promise, this.#close.promise, cancelled.promise]),
          OUTPUT_GRACE_MS,
        );
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
    if (signal?.aborted) {
      throw await this.#abandonStart("cancelled before readiness");
    }
    if (this.#ready) return { pid: child.pid, logPath: opts.logFile };
    const info = this.#exitInfo;
    throw await this.#abandonStart(
      info !== null
        ? `child exited before readiness (exit code ${info.code ?? "?"}, signal ${info.signal ?? "none"})`
        : `readiness marker ${JSON.stringify(opts.readyMarker)} not seen within ${opts.startTimeoutMs}ms`,
    );
  }

  /**
   * Terminate the child and verify its ports are free, within `timeoutMs`
   * when given. Resolves at once when nothing was started.
   */
  finish(options: { readonly timeoutMs?: number } = {}): Promise<void> {
    if (this.#child === null) return Promise.resolve();
    this.#finishResult ??= this.#finish(this.#finishBounds(options.timeoutMs));
    return this.#finishResult;
  }

  #finishBounds(timeoutMs?: number): FinishBounds {
    const { finishTimeoutMs, portFreeTimeoutMs } = this.#options;
    const share = (part: number, limit: number) =>
      timeoutMs === undefined
        ? limit
        : Math.min(
            limit,
            Math.max(
              MIN_STEP_MS,
              Math.round((timeoutMs - FINISH_MARGIN_MS) * part),
            ),
          );
    return {
      termMs: share(0.6, finishTimeoutMs),
      killMs: share(0.2, finishTimeoutMs),
      portsMs: share(0.2, portFreeTimeoutMs),
    };
  }

  async #finish(bounds: FinishBounds): Promise<void> {
    const { logFile, onWarning } = this.#options;
    if (!(await this.#terminateChild(bounds.termMs, bounds.killMs))) {
      await this.#endLog();
      throw new SpawnError(
        `tauri spawn finish: pid ${this.pid} did not exit within ${bounds.termMs}ms after SIGTERM; SIGKILL escalation left it alive; log: ${logFile}`,
      );
    }
    this.#removeInterruptHooks();
    const outputHeld = await this.#releaseOutput();
    // A child that exited before readiness never owned the ports (the
    // script refuses to start when they are taken), so a bound port then
    // belongs to someone else and is not ours to report.
    const bound = this.#ready ? await this.#portsStillBound(bounds.portsMs) : [];
    if (bound.length > 0) {
      await this.#endLog();
      throw new SpawnError(
        `tauri spawn finish: ports still bound after the command (pid ${this.pid}) exited: ${bound
          .map((p) => `${p.host}:${p.port}`)
          .join(", ")}; the app it opened may still be running; log: ${logFile}`,
      );
    }
    if (outputHeld) {
      // Not a failure: compilers leave cache servers behind.
      const warning = `tauri spawn finish: a process started by the command (pid ${this.pid}) still holds its output and may still be running; log: ${logFile}`;
      this.#logStream?.write(`\n${warning}\n`);
      await this.#endLog();
      onWarning(warning);
      return;
    }
    await this.#endLog();
  }

  #watchOutput(
    stream: ChildProcess["stdout"],
    onMarker: () => void,
  ): void {
    // One decoder and one search buffer per stream, so that neither a split
    // character nor the other stream's output can break the marker.
    const decoder = new StringDecoder("utf8");
    let recent = "";
    stream?.on("data", (chunk: Buffer) => {
      this.#logStream?.write(chunk);
      const text = decoder.write(chunk);
      this.#appendTail(text);
      if (this.#ready) return;
      const searched = recent + text;
      if (searched.includes(this.#options.readyMarker)) {
        this.#ready = true;
        onMarker();
      }
      recent = searched.slice(-TAIL_LIMIT);
    });
  }

  #appendTail(text: string): void {
    this.#tail = (this.#tail + text).slice(-TAIL_LIMIT);
  }

  #startError(reason: string): SpawnError {
    return new SpawnError(
      `tauri spawn: ${reason}; log: ${this.#options.logFile}\n--- output tail ---\n${this.#tail || "(no output)"}`,
    );
  }

  async #spawnFailure(err: Error): Promise<SpawnError> {
    const { command, cwd } = this.#options;
    // A missing cwd is reported as if the command were missing: name both.
    const reason = `cannot start command ${JSON.stringify(command)} in ${JSON.stringify(cwd ?? process.cwd())}: ${err.message}`;
    this.#logStream?.write(`${reason}\n`);
    await this.#endLog();
    return this.#startError(reason);
  }

  /** Leave nothing of ours running after a failed start, or say what is. */
  async #abandonStart(reason: string): Promise<SpawnError> {
    const { finishTimeoutMs } = this.#options;
    let detail = "";
    if (await this.#terminateChild(finishTimeoutMs, finishTimeoutMs)) {
      this.#removeInterruptHooks();
      if (await this.#releaseOutput()) {
        detail = `; a process started by the command (pid ${this.pid}) still holds its output and may still be running`;
      }
    } else {
      detail = `; pid ${this.pid} is still alive after SIGKILL`;
    }
    await this.#endLog();
    return this.#startError(`${reason}${detail}`);
  }

  /** SIGTERM, then SIGKILL, each with a bounded wait. True once it exited. */
  async #terminateChild(termMs: number, killMs: number): Promise<boolean> {
    this.#signalChild("SIGTERM");
    if (await settlesWithin(this.#exit.promise, termMs)) return true;
    this.#signalChild("SIGKILL");
    return settlesWithin(this.#exit.promise, killMs);
  }

  /** Synchronous: also runs from the process `exit` hook. */
  #signalChild(signal: "SIGTERM" | "SIGKILL"): void {
    if (this.#child === null || this.#exitInfo !== null) return;
    this.#child.kill(signal);
  }

  /**
   * After the child's exit, wait briefly for its output to end and then let
   * go of it. True when a descendant was still holding it open.
   */
  async #releaseOutput(): Promise<boolean> {
    if (this.#outputClosed) return false;
    if (await settlesWithin(this.#close.promise, OUTPUT_GRACE_MS)) return false;
    this.#child?.stdout?.destroy();
    this.#child?.stderr?.destroy();
    return true;
  }

  async #portsStillBound(timeoutMs: number): Promise<LifecyclePort[]> {
    const deadline = Date.now() + timeoutMs;
    let bound = this.#options.ports.filter((p) => p.port > 0);
    for (;;) {
      const probeMs = Math.min(500, Math.max(MIN_STEP_MS, deadline - Date.now()));
      const free = await Promise.all(
        bound.map((p) => isPortFree(p.host, p.port, probeMs)),
      );
      bound = bound.filter((_, index) => !free[index]);
      const left = deadline - Date.now();
      if (bound.length === 0 || left <= 0) return bound;
      await sleep(Math.min(200, left));
    }
  }

  #registerInterruptHooks(): void {
    const forward = () => this.#signalChild("SIGTERM");
    this.#hooks = new Map([
      ["SIGINT", forward],
      ["SIGTERM", forward],
      // Never SIGKILL here: a script killed halfway leaves its app running,
      // while one that got SIGTERM finishes its teardown after the runner.
      ["exit", forward],
    ]);
    for (const [event, hook] of this.#hooks) {
      this.#options.processRef.on(event, hook);
    }
  }

  #removeInterruptHooks(): void {
    const ref = this.#options.processRef;
    const off = ref.off ?? ref.removeListener;
    for (const [event, hook] of this.#hooks ?? []) off?.call(ref, event, hook);
    this.#hooks = null;
  }

  async #endLog(): Promise<void> {
    const stream = this.#logStream;
    this.#logStream = null;
    stream?.end();
    await this.#logClosed;
  }
}
