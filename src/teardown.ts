/** What both spawn lifecycles share: ports, time budgets and process hooks. */
import { execFileSync } from "node:child_process";
import { connect, createServer, type Server } from "node:net";

export class SpawnError extends Error {}

export interface LifecyclePort {
  readonly host: string;
  readonly port: number;
}

/** Minimal subset of `process` the interrupt hooks need (fakeable in tests). */
export interface ProcessHookTarget {
  on(event: string, listener: () => void): unknown;
  off?(event: string, listener: () => void): unknown;
  removeListener?(event: string, listener: () => void): unknown;
  listenerCount?(event: string): number;
  readonly pid?: number;
  kill?(pid: number, signal: string): unknown;
}

/** Characters of output kept for error messages and for output searches. */
export const TAIL_LIMIT = 8_000;
/** Part of a `finish` budget left for the output grace period and overhead. */
const FINISH_MARGIN_MS = 1_000;
const MIN_STEP_MS = 100;
const PROBE_MS = 500;

/** Connect errors that prove nothing listens. Any other one proves nothing. */
const FREE_CODES: ReadonlySet<string | undefined> = new Set([
  "ECONNREFUSED",
  "EADDRNOTAVAIL",
  "EAFNOSUPPORT",
  "ENETUNREACH",
  "EHOSTUNREACH",
]);

export const ON_WINDOWS = process.platform === "win32";

export const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Whether `promise` settles within `ms`; leaves no timer behind. */
export async function settlesWithin(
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

/**
 * Ends a process of Windows and what it started. There is no signal there that
 * asks an app to close. Only for a child that has not exited, whose PID cannot
 * be reused: once it is gone, nothing tells what it left behind.
 */
export function killWindowsTree(pid: number): void {
  try {
    execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
  } catch {
    // It also fails when a part had just ended. The exit of the child decides.
  }
}

/** `unknown`: neither a connection nor a proof that nothing listens. */
export function probePort(
  { host, port }: LifecyclePort,
  timeoutMs = PROBE_MS,
): Promise<"open" | "free" | "unknown"> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (result: "open" | "free" | "unknown") => {
      socket.destroy();
      resolve(result);
    };
    socket.once("connect", () => done("open"));
    // Stays attached: a late error must not become an uncaught exception.
    socket.on("error", (err: NodeJS.ErrnoException) =>
      done(FREE_CODES.has(err.code) ? "free" : "unknown"),
    );
    socket.setTimeout(timeoutMs, () => done("unknown"));
  });
}

/** True only when it is proved that nothing listens on host:port. */
export async function isPortFree(
  host: string,
  port: number,
  timeoutMs?: number,
): Promise<boolean> {
  return (await probePort({ host, port }, timeoutMs)) === "free";
}

/**
 * Listens on `[::1]:<port>` until it is closed or the process dies. `null` where
 * the computer has no IPv6. It does not keep the process alive.
 */
export async function holdPort(port: number): Promise<Server | null> {
  for (let tries = 3; ; tries--) {
    const server = createServer((socket) => socket.destroy());
    try {
      await new Promise<void>((resolve, reject) => {
        server.on("error", reject);
        server.listen(port, "::1", resolve);
      });
      return server.unref();
    } catch (err) {
      const { code } = err as NodeJS.ErrnoException;
      if (code === "EADDRNOTAVAIL" || code === "EAFNOSUPPORT") return null;
      if (code !== "EADDRINUSE" || tries === 1) throw err;
      // Linux can refuse two that ask at the same instant, and then nobody has it.
      await sleep(Math.random() * 50);
    }
  }
}

/** A server on `localhost` may listen on either family alone. */
export function localPorts(ports: readonly number[] = []): LifecyclePort[] {
  return ports.flatMap((port) => [
    { host: "127.0.0.1", port },
    { host: "::1", port },
  ]);
}

export async function portsInUse(
  ports: readonly LifecyclePort[],
  probeMs?: number,
): Promise<LifecyclePort[]> {
  const free = await Promise.all(
    ports.map((p) => isPortFree(p.host, p.port, probeMs)),
  );
  return ports.filter((_, index) => !free[index]);
}

/** The ports still in use once `timeoutMs` has passed; [] as soon as none is. */
export async function portsStillBound(
  ports: readonly LifecyclePort[],
  timeoutMs: number,
): Promise<LifecyclePort[]> {
  const deadline = Date.now() + timeoutMs;
  let bound = ports.filter((p) => p.port > 0);
  for (;;) {
    bound = await portsInUse(
      bound,
      Math.min(PROBE_MS, Math.max(MIN_STEP_MS, deadline - Date.now())),
    );
    const left = deadline - Date.now();
    if (bound.length === 0 || left <= 0) return bound;
    await sleep(Math.min(200, left));
  }
}

export const formatPorts = (ports: readonly LifecyclePort[]): string =>
  ports.map((p) => `${p.host}:${p.port}`).join(", ");

export interface FinishLimits {
  readonly finishTimeoutMs: number;
  readonly portFreeTimeoutMs: number;
}

export interface FinishBounds {
  readonly termMs: number;
  readonly killMs: number;
  readonly portsMs: number;
}

/** Splits the runner's cleanup budget, never beyond the configured limits. */
export function finishBounds(
  { finishTimeoutMs, portFreeTimeoutMs }: FinishLimits,
  timeoutMs?: number,
): FinishBounds {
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

/** Registers one listener per event; the returned function removes them. */
export function addProcessHooks(
  target: ProcessHookTarget,
  hooks: Readonly<Record<string, () => void>>,
): () => void {
  for (const [event, hook] of Object.entries(hooks)) target.on(event, hook);
  return () => {
    const off = target.off ?? target.removeListener;
    for (const [event, hook] of Object.entries(hooks)) {
      off?.call(target, event, hook);
    }
  };
}

/**
 * Ends the handling of a signal as if `hook` had never been there: with no
 * other listener left, the process gets the signal again and its default.
 * With one, that listener decides, be it the host's or another app's hook.
 */
export function yieldSignal(
  target: ProcessHookTarget,
  signal: string,
  hook: () => void,
): void {
  (target.off ?? target.removeListener)?.call(target, signal, hook);
  if (target.listenerCount?.(signal) === 0 && target.pid !== undefined) {
    // Windows cannot send most signals, and ends the process with this one.
    target.kill?.(target.pid, ON_WINDOWS ? "SIGTERM" : signal);
  }
}
