/**
 * Spawn-mode lifecycle for the isolated e2e instance.
 *
 * The configured launch command owns port refusal, isolation env and the
 * PID-reuse-safe tree teardown. Spawn mode waits for its readiness marker
 * on stdout/stderr; the engine's identity guard and `ready` expression in
 * `init` are the second stage.
 *
 * `finish` sends SIGTERM to the script's PID only — the script's EXIT trap
 * tears down its own tree — after verifying the PID still belongs to the
 * child spawned here (start time from `/proc/<pid>/stat` or `ps`). If needed,
 * it escalates to SIGKILL under the same guard and waits a bounded time before
 * verifying the configured ports are free. It is idempotent and never
 * signals anything else.
 *
 * If the runner is interrupted after `prepare`, hooks registered in
 * `start` forward SIGTERM to the child (on SIGINT/SIGTERM/exit); `finish`
 * removes them.
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import {
  createWriteStream,
  mkdirSync,
  readFileSync,
  type WriteStream,
} from "node:fs";
import { connect, type Socket } from "node:net";
import { dirname } from "node:path";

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
  /** Start-time source; defaults to `/proc/<pid>/stat` field 22. */
  readonly readStartTime?: (pid: number) => string | null;
}

export class SpawnError extends Error {}

/** Field 22 (starttime) of `/proc/<pid>/stat` text, or null when absent. */
export function parseProcStartTime(statText: string): string | null {
  // After stripping "pid (comm) ", $1 is state (field 3) and $20 in awk
  // terms is starttime (field 22) — index 19 here. Anchoring on the
  // LAST ')' keeps a comm with spaces/parens from shifting the fields.
  const close = statText.lastIndexOf(") ");
  if (close < 0) return null;
  const rest = statText.slice(close + 2).trim().split(/\s+/);
  return rest[19] ?? null;
}

export function readProcStartTime(
  pid: number,
  readFile?: (path: string) => string,
): string | null {
  try {
    const read = readFile ?? defaultReadFile;
    return parseProcStartTime(read(`/proc/${pid}/stat`));
  } catch {
    return null;
  }
}

function defaultReadFile(path: string): string {
  // Synchronous read: the PID/start-time guard must be decided inline
  // (also from the process `exit` hook, where async work cannot run).
  return readFileSync(path, "utf8");
}

/** Portable PID start-time guard: /proc when available, ps elsewhere. */
export function readProcessStartTime(pid: number): string | null {
  const proc = readProcStartTime(pid);
  if (proc !== null) return proc;
  try {
    const value = execFileSync("ps", ["-p", String(pid), "-o", "lstart="], {
      encoding: "utf8",
    }).trim();
    return value === "" ? null : value;
  } catch {
    return null;
  }
}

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

interface CloseInfo {
  readonly code: number | null;
  readonly signal: string | null;
}

export class SpawnLifecycle {
  readonly #options: Required<Omit<SpawnLifecycleOptions,
    "args" | "cwd" | "env" | "ports" | "processRef" | "readStartTime">> & {
    readonly args: readonly string[];
    readonly cwd?: string;
    readonly env: Readonly<Record<string, string>>;
    readonly ports: readonly LifecyclePort[];
    readonly processRef: ProcessHookTarget;
    readonly readStartTime: (pid: number) => string | null;
  };

  #child: ChildProcess | null = null;
  #pid: number | null = null;
  #startTime: string | null = null;
  #logStream: WriteStream | null = null;
  #logClosed: Promise<void> | null = null;
  #tail = "";
  #started = false;
  /** The readiness marker was seen: the instance (and its ports) were ours. */
  #ready = false;
  #finished = false;
  #closeInfo: CloseInfo | null = null;
  #closePromise: Promise<CloseInfo> | null = null;
  #resolveClose: ((info: CloseInfo) => void) | null = null;
  #interruptHandler: (() => void) | null = null;
  #interruptTerminationFailed = false;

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
      readStartTime: options.readStartTime ?? readProcessStartTime,
    };
  }

  /** PID of the spawned child (kept after exit/finish for reporting). */
  get pid(): number | null {
    return this.#pid;
  }

  get logPath(): string {
    return this.#options.logFile;
  }

  get exited(): boolean {
    return this.#closeInfo !== null;
  }

  /**
   * Spawn the child and wait for the readiness marker. On early exit,
   * failure carries the exit code/signal, the log path and the output
   * tail. On timeout the child is terminated first.
   */
  async start(): Promise<{ pid: number; logPath: string }> {
    if (this.#started && this.#pid !== null) {
      return { pid: this.#pid, logPath: this.#options.logFile };
    }
    const opts = this.#options;
    mkdirSync(dirname(opts.logFile), { recursive: true });
    const logStream = createWriteStream(opts.logFile, { flags: "w" });
    this.#logStream = logStream;
    this.#logClosed = new Promise<void>((resolve) => {
      logStream.once("close", resolve);
    });
    logStream.on("error", (err) => {
      this.#tail = `${this.#tail}\n${err.message}`.slice(-8_000);
    });

    let markerResolve: (() => void) | null = null;
    const markerSeen = new Promise<void>((resolve) => {
      markerResolve = resolve;
    });
    const onData = (chunk: Buffer) => {
      const text = chunk.toString();
      this.#logStream?.write(text);
      this.#tail = (this.#tail + text).slice(-8_000);
      // Search the tail, not the chunk: a pipe can split the marker.
      if (markerResolve !== null && this.#tail.includes(opts.readyMarker)) {
        const resolve = markerResolve;
        markerResolve = null;
        resolve();
      }
    };

    const child = spawn(opts.command, [...opts.args], {
      cwd: opts.cwd,
      env: { ...process.env, ...opts.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.#child = child;
    this.#pid = child.pid ?? null;
    this.#closePromise = new Promise<CloseInfo>((resolve) => {
      this.#resolveClose = resolve;
    });
    child.once("close", (code, signal) => {
      this.#closeInfo = { code, signal };
      this.#resolveClose?.(this.#closeInfo);
    });
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);

    if (this.#pid === null) {
      const info = await this.#closePromise;
      await this.#cleanupAfterFailedStart();
      throw new SpawnError(
        `tauri spawn: child failed to start (exit code ${info.code}, signal ${info.signal}); log: ${opts.logFile}\n--- output tail ---\n${this.#tail || "(no output)"}`,
      );
    }

    // Capture the start time right after spawn (retry briefly: /proc
    // entry appears with the process; a fast-exiting child may leave
    // it null, which the guard then treats as "cannot prove reuse").
    for (let attempt = 0; attempt < 50 && this.#startTime === null; attempt++) {
      this.#startTime = opts.readStartTime(this.#pid);
      if (this.#startTime !== null || this.#closeInfo !== null) break;
      await sleep(10);
    }

    this.#started = true;
    this.#registerInterruptHooks();

    let startTimer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<never>((_, reject) => {
      startTimer = setTimeout(() => {
        reject(
          new SpawnError(
            `tauri spawn: readiness marker ${JSON.stringify(opts.readyMarker)} not seen within ${opts.startTimeoutMs}ms; log: ${opts.logFile}\n--- output tail ---\n${this.#tail || "(no output)"}`,
          ),
        );
      }, opts.startTimeoutMs);
    });
    try {
      const winner = await Promise.race([
        markerSeen.then(() => "ready" as const),
        this.#closePromise.then(() => "closed" as const),
        timeout,
      ]);
      if (winner === "ready") {
        this.#ready = true;
        return { pid: this.#pid, logPath: opts.logFile };
      }
      // Child closed before readiness: `close` fires after stdio
      // flushes, so the tail/log are complete.
      const info = this.#closeInfo;
      await this.#cleanupAfterFailedStart();
      throw new SpawnError(
        `tauri spawn: child exited before readiness (exit code ${info?.code ?? "?"}, signal ${info?.signal ?? "none"}); log: ${opts.logFile}\n--- output tail ---\n${this.#tail || "(no output)"}`,
      );
    } catch (err) {
      if (err instanceof SpawnError && err.message.startsWith("tauri spawn: readiness marker")) {
        // Timeout: tear the child down (bounded) before failing, so a
        // timed-out start leaves nothing running. Do not hide a failed
        // termination behind the original readiness error.
        const outcome = await this.#terminateChild();
        await this.#cleanupAfterFailedStart();
        if (outcome !== "exited") {
          const detail =
            outcome === "guard-failed"
              ? `termination outcome: guard-failed (PID start-time guard changed); child may still be running`
              : `termination outcome: timeout (child still alive after SIGKILL)`;
          throw new SpawnError(`${err.message}\n${detail}; log: ${opts.logFile}`);
        }
      }
      throw err;
    } finally {
      if (startTimer !== null) clearTimeout(startTimer);
    }
  }

  /**
   * SIGTERM the child (guarded), wait bounded for exit, verify ports
   * free. Idempotent: repeated calls after a successful finish (or
   * before any start) resolve immediately.
   */
  async finish(): Promise<void> {
    if (this.#finished) return;
    this.#finished = true;
    this.#removeInterruptHooks();
    if (this.#child === null || this.#pid === null) {
      await this.#endLog();
      return;
    }
    if (this.#closeInfo === null) {
      const outcome = await this.#terminateChild();
      if (outcome === "guard-failed") {
        // The PID no longer proves to be the child we spawned (reused):
        // signalling it would hit a stranger. Detach without waiting unless
        // an interrupt already proved that the guard failed.
        await this.#endLog();
        if (this.#interruptTerminationFailed) {
          throw new SpawnError(
            `tauri spawn finish: pid ${this.#pid} termination guard failed after interrupt; log: ${this.#options.logFile}`,
          );
        }
        return;
      }
      if (outcome === "timeout") {
        await this.#endLog();
        throw new SpawnError(
          `tauri spawn finish: pid ${this.#pid} did not exit within ${this.#options.finishTimeoutMs}ms after SIGTERM; SIGKILL escalation left it alive; log: ${this.#options.logFile}`,
        );
      }
    }
    await this.#endLog();
    // A child that exited before readiness never owned the ports (the
    // script refuses to start when they are taken), so a bound port then
    // belongs to someone else and is not ours to report.
    if (this.#ready) await this.#verifyPortsFree();
  }

  /** Bounded SIGTERM/SIGKILL+wait used by finish and start timeout. */
  async #terminateChild(): Promise<"exited" | "timeout" | "guard-failed"> {
    if (this.#child === null || this.#pid === null) return "exited";
    if (this.#closeInfo !== null) return "exited";
    if (!this.#signalChildIfOurs("SIGTERM")) return "guard-failed";
    const timeoutMs = this.#options.finishTimeoutMs;
    if ((await this.#waitForClose(timeoutMs)) === "exited") return "exited";
    if (this.#closeInfo !== null) return "exited";
    // A process that ignores SIGTERM must not survive a failed start or
    // finish. Use the same identity guard for the escalation.
    if (!this.#signalChildIfOurs("SIGKILL")) return "guard-failed";
    return this.#waitForClose(timeoutMs);
  }

  async #waitForClose(timeoutMs: number): Promise<"exited" | "timeout"> {
    if (this.#closeInfo !== null) return "exited";
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
    });
    try {
      return await Promise.race([
        (this.#closePromise ?? Promise.resolve({ code: null, signal: null })).then(
          () => "exited" as const,
        ),
        timeout,
      ]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  /**
   * Signal iff the pid still carries the start time recorded at spawn.
   * Returns false when the start time is missing or differs (PID reused
   * by a stranger). Synchronous: also safe from the process `exit` hook.
   */
  #signalChildIfOurs(signal: "SIGTERM" | "SIGKILL" = "SIGTERM"): boolean {
    if (this.#pid === null) return false;
    if (this.#startTime === null) return false;
    const current = this.#options.readStartTime(this.#pid);
    if (current === null || current !== this.#startTime) return false;
    try {
      process.kill(this.#pid, signal);
    } catch {
      // Already gone (ESRCH): the close wait decides the outcome.
    }
    return true;
  }

  async #verifyPortsFree(): Promise<void> {
    const ports = this.#options.ports;
    if (ports.length === 0) return;
    const deadline = Date.now() + this.#options.portFreeTimeoutMs;
    let bound = ports.filter((p) => p.port > 0);
    while (bound.length > 0 && Date.now() < deadline) {
      const still: LifecyclePort[] = [];
      for (const p of bound) {
        if (!(await isPortFree(p.host, p.port))) still.push(p);
      }
      bound = still;
      if (bound.length > 0) await sleep(200);
    }
    if (bound.length > 0) {
      throw new SpawnError(
        `tauri spawn finish: ports still bound after child exit: ${bound
          .map((p) => `${p.host}:${p.port}`)
          .join(", ")}; log: ${this.#options.logFile}`,
      );
    }
  }

  #registerInterruptHooks(): void {
    if (this.#interruptHandler !== null) return;
    this.#interruptTerminationFailed = false;
    const handler = () => {
      if (!this.#signalChildIfOurs("SIGTERM") && this.#closeInfo === null) {
        // An exit hook cannot await the bounded escalation. Remember the
        // guard failure so finish can report it instead of dropping it.
        this.#interruptTerminationFailed = true;
      }
    };
    this.#interruptHandler = handler;
    for (const event of ["SIGINT", "SIGTERM", "exit"]) {
      this.#options.processRef.on(event, handler);
    }
  }

  #removeInterruptHooks(): void {
    if (this.#interruptHandler === null) return;
    const ref = this.#options.processRef;
    const off = ref.off ?? ref.removeListener;
    if (off !== undefined) {
      for (const event of ["SIGINT", "SIGTERM", "exit"]) {
        off.call(ref, event, this.#interruptHandler);
      }
    }
    this.#interruptHandler = null;
  }

  async #cleanupAfterFailedStart(): Promise<void> {
    this.#removeInterruptHooks();
    await this.#endLog();
  }

  async #endLog(): Promise<void> {
    const stream = this.#logStream;
    this.#logStream = null;
    if (stream !== null) stream.end();
    await this.#logClosed;
  }
}
