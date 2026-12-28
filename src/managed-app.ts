/**
 * Spawn-mode lifecycle for an app the engine opens itself.
 *
 * `start` refuses ports already in use, runs the build commands, opens the
 * app and waits until its WebDriver server answers, or for the line the bridge
 * plugin prints once it listens. Every
 * command runs in its own `ProcessGroup`, the only thing here that signals,
 * so a stranger's process is never touched. A failed or cancelled start
 * terminates the group it had open.
 *
 * From the first check to the end it also listens on `[::1]`, on the port of
 * the app, which listens on IPv4. So of two runs that start together, only one
 * goes on: neither would see the app of the other before it opens.
 *
 * `finish` terminates the app's group and verifies that its ports are free.
 * It rejects when the group survives, when it can no longer be proved ours,
 * and when a port is still in use. A repeated call returns the first outcome.
 *
 * If the runner is interrupted, process hooks signal the open group. Unlike a
 * launch script, the app has no teardown of its own to finish, so the `exit`
 * hook kills. So does the SIGHUP one: the app is in a session of its own, and
 * a closed terminal reaches only the runner.
 */
import { appendFileSync, closeSync, mkdirSync, openSync } from "node:fs";
import type { Server } from "node:net";
import { join, resolve } from "node:path";
import { answersWebDriver } from "./connect.ts";
import {
  BRIDGE_PORT_VARIABLE,
  isStringRecord,
  PORT_VARIABLES,
  portVariableRefusal,
  type TauriAppOptions,
  type TauriCommand,
} from "./options.ts";
import {
  ProcessGroup,
  type OutputStream,
  type ProcessExit,
  type ProcessGroupOptions,
  type TerminateOutcome,
} from "./process-group.ts";
import {
  addProcessHooks,
  finishBounds,
  formatPorts,
  holdPort,
  localPorts,
  portsInUse,
  portsStillBound,
  probePort,
  settlesWithin,
  SpawnError,
  TAIL_LIMIT,
  type FinishBounds,
  type LifecyclePort,
  type ProcessHookTarget,
  yieldSignal,
} from "./teardown.ts";

export interface ManagedAppOptions
  extends Pick<ProcessGroupOptions, "listGroup" | "kill"> {
  readonly app: TauriAppOptions;
  /** Base of every relative `cwd`. */
  readonly projectRoot: string;
  /** New directory for the log and the app's data. */
  readonly runDir: string;
  readonly bridgePort: number;
  /** Extra env for every command, on top of the inherited environment. */
  readonly env?: Readonly<Record<string, string>>;
  /** Bound for the builds and the app's start together. */
  readonly startTimeoutMs?: number;
  /** Bound for each termination-signal wait. */
  readonly finishTimeoutMs?: number;
  /** Bound for the port check after the app is gone. */
  readonly portFreeTimeoutMs?: number;
  readonly processRef?: ProcessHookTarget;
  /** Told about what does not fail `finish`; also written to the log. */
  readonly onWarning?: (message: string) => void;
}

/** For what a build command leaves running, such as a compiler's helper. */
const BUILD_LEFTOVERS = { termTimeoutMs: 5_000, killTimeoutMs: 2_000 };
const CONFIRM_POLL_MS = 100;
/** For an app that is still opening, and so may be slow to answer. */
const ANSWER_MS = 1_000;
/** For an app that is open to answer, when `startTimeoutMs` leaves as much. */
const OPEN_MS = 120_000;
/** Without an answer for this long, the run says what it waits for. */
const SILENT_MS = 10_000;
/** For WebDriver to answer in an app whose bridge is on another port. */
const OTHER_PORT_MS = 2_000;
const LOOPBACK = "127.0.0.1";
const BRIDGE_LINE = /WebSocket server listening on: (.+):(\d+)$/;

/** Rejects once the start is out of time or cancelled. */
type Until = <T>(promise: Promise<T>) => Promise<T>;

export class ManagedApp {
  readonly #options: ManagedAppOptions;
  readonly #ports: readonly LifecyclePort[];
  readonly #limits: { finishTimeoutMs: number; portFreeTimeoutMs: number };
  readonly #startTimeoutMs: number;

  /** The group open now: a build command's, then the app's. */
  #group: ProcessGroup | null = null;
  /** How the last termination of `#group` ended. */
  #outcome: TerminateOutcome | null = null;
  /** The group a process hook ended: its command did not exit on its own. */
  #interrupted: ProcessGroup | null = null;
  #appPid: number | null = null;
  #ready = false;
  /** What `start` is doing, for the message of a timeout. */
  #step = "checking the ports";
  #held: Server | null = null;
  #log: number | null = null;
  #tail = "";
  #removeHooks: (() => void) | null = null;
  #startResult: Promise<{ pid: number; logPath: string }> | null = null;
  #finishResult: Promise<void> | null = null;

  constructor(options: ManagedAppOptions) {
    this.#options = options;
    this.#ports = [
      { host: LOOPBACK, port: options.bridgePort },
      // What listens on `[::1]` there is this run.
      ...localPorts(options.app.ports).filter(
        ({ host, port }) => host === LOOPBACK || port !== options.bridgePort,
      ),
    ];
    this.#startTimeoutMs = options.startTimeoutMs ?? 600_000;
    this.#limits = {
      finishTimeoutMs: options.finishTimeoutMs ?? 30_000,
      portFreeTimeoutMs: options.portFreeTimeoutMs ?? 5_000,
    };
  }

  /** PID of the app (kept after exit/finish for reporting). */
  get pid(): number | null {
    return this.#appPid;
  }

  get logPath(): string {
    return join(this.#options.runDir, "run.log");
  }

  /**
   * Build, open the app and wait until it can be driven. A failure carries its
   * reason, the log path and the output tail, and leaves nothing running or
   * says what is. A repeated call returns the first outcome.
   */
  start(signal?: AbortSignal): Promise<{ pid: number; logPath: string }> {
    this.#startResult ??= this.#start(signal);
    return this.#startResult;
  }

  /**
   * Terminate the app and verify its ports are free, within `timeoutMs` when
   * given. Resolves at once when nothing is open.
   */
  finish(options: { readonly timeoutMs?: number } = {}): Promise<void> {
    if (this.#finishResult === null && this.#group === null) {
      return Promise.resolve();
    }
    this.#finishResult ??= this.#finish(
      finishBounds(this.#limits, options.timeoutMs),
    );
    return this.#finishResult;
  }

  async #start(
    signal?: AbortSignal,
  ): Promise<{ pid: number; logPath: string }> {
    if (signal?.aborted) {
      throw new SpawnError("tauri spawn: cancelled before the app started");
    }
    const stopped = Promise.withResolvers<never>();
    stopped.promise.catch(() => {}); // Also rejects while nobody waits.
    const onAbort = () =>
      stopped.reject(new SpawnError(`cancelled while ${this.#step}`));
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(
      () => stopped.reject(this.#outOfTime(`${this.#startTimeoutMs}ms`)),
      this.#startTimeoutMs,
    );
    try {
      const pid = await this.#open((promise) =>
        Promise.race([stopped.promise, promise]),
      );
      return { pid, logPath: this.logPath };
    } catch (err) {
      throw await this.#abandonStart(err as Error);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  async #open(until: Until): Promise<number> {
    const { app, projectRoot, runDir, bridgePort } = this.#options;
    const dataDir = join(runDir, "data");
    mkdirSync(runDir, { recursive: true });
    mkdirSync(dataDir); // Not recursive: an existing one may not be empty.
    this.#log = openSync(this.logPath, "w");
    await this.#holdPort();
    const appEnv = resolveAppEnv(app, { dataDir, bridgePort });
    const inherited = definedEntries({ ...process.env, ...this.#options.env });
    for (const name of PORT_VARIABLES) delete inherited[name]; // For the app alone.

    await until(this.#refuseBusyPorts());
    for (const [index, command] of (app.build ?? []).entries()) {
      const name = `build[${index}] ${JSON.stringify(command.command)}`;
      this.#step = `running ${name}`;
      const env = { ...inherited, ...command.env };
      const group = await this.#spawn(name, command, projectRoot, env);
      const exit = await until(group.exit);
      const outcome = await until(this.#terminate(BUILD_LEFTOVERS));
      if (exit.code !== 0) {
        throw new SpawnError(`${name} failed (${describeExit(exit)})`);
      }
      if (outcome !== "gone") {
        throw new SpawnError(`${name} ${outcome === "survived" ? "left" : "may have left"} processes running`);
      }
    }

    // A build can take minutes, or start a server of its own.
    this.#step = "checking the ports";
    await until(this.#refuseBusyPorts());
    const expected = `WebSocket server listening on: 127.0.0.1:${bridgePort}`;
    this.#step = `waiting for the app to answer WebDriver on 127.0.0.1:${bridgePort}, or to print ${JSON.stringify(expected)}`;
    const line = Promise.withResolvers<LifecyclePort>();
    const group = await this.#spawn(
      `app ${JSON.stringify(app.command)}`,
      app,
      projectRoot,
      {
        ...inherited,
        ...appEnv,
        ...Object.fromEntries(PORT_VARIABLES.map((name) => [name, String(bridgePort)])),
      },
      watchBridgeLine(line.resolve),
    );
    this.#appPid = group.pid;
    await this.#waitForServer(group, line.promise, until);
    this.#ready = true;
    return group.pid;
  }

  async #waitForServer(
    group: ProcessGroup,
    line: Promise<LifecyclePort>,
    until: Until,
  ): Promise<void> {
    const { bridgePort } = this.#options;
    const seen: { bridge?: LifecyclePort; at: number } = { at: 0 };
    void line.then((bridge) => {
      Object.assign(seen, { bridge, at: performance.now() });
      if (this.#ready && bridge.host !== LOOPBACK) this.#warn(openBridge(bridge));
    });
    const opened = performance.now();
    let isSaid = false;
    while (group.exited === null) {
      const waited = performance.now() - opened;
      if (waited > OPEN_MS) throw this.#outOfTime(`${OPEN_MS}ms of opening`);
      if (waited > SILENT_MS && !isSaid) {
        isSaid = true;
        this.#warn(`tauri spawn: still ${this.#step}; log: ${this.logPath}`);
      }
      const { bridge } = seen;
      const up =
        bridge?.port === bridgePort
          ? (await until(probePort(bridge))) === "open"
          : await until(answersWebDriver(LOOPBACK, bridgePort, ANSWER_MS));
      // Also with WebDriver up, and when the line came during the question.
      if (seen.bridge !== undefined && seen.bridge.host !== LOOPBACK) {
        throw new SpawnError(openBridge(seen.bridge));
      }
      if (up && group.exited === null) return;
      // In an app with both plugins, the bridge can be the first to speak.
      if (
        bridge !== undefined &&
        bridge.port !== bridgePort &&
        performance.now() - seen.at > OTHER_PORT_MS
      ) {
        throw new SpawnError(
          `the bridge listens on ${formatPorts([bridge])}, not on port ${bridgePort}, where no WebDriver server answers: the app must pass ${BRIDGE_PORT_VARIABLE} to the bridge's base_port`,
        );
      }
      await until(settlesWithin(group.exit, CONFIRM_POLL_MS));
    }
    throw new SpawnError(
      `the app exited before its WebDriver server or bridge was up (${describeExit(await group.exit)})`,
    );
  }

  #outOfTime(limit: string): SpawnError {
    const cause =
      this.#appPid === null ? "" : "; the usual causes: the plugin is not registered in the app, or the command still compiles, which goes in `build`";
    return new SpawnError(`not ready within ${limit}, while ${this.#step}${cause}`);
  }

  async #holdPort(): Promise<void> {
    const { bridgePort: port } = this.#options;
    try {
      this.#held = await holdPort(port);
    } catch (err) {
      const { code, message } = err as NodeJS.ErrnoException;
      const held = { host: "::1", port };
      throw code === "EADDRINUSE"
        ? portInUse(held)
        : new SpawnError(`cannot hold port ${formatPorts([held])}: ${message}`);
    }
  }

  async #letGo(): Promise<void> {
    const held = this.#held;
    this.#held = null;
    if (held !== null) await new Promise((resolve) => held.close(resolve));
  }

  async #refuseBusyPorts(): Promise<void> {
    const [busy] = await portsInUse(this.#ports);
    if (busy !== undefined) throw portInUse(busy);
  }

  async #spawn(
    name: string,
    command: Pick<TauriCommand, "command" | "args" | "cwd">,
    projectRoot: string,
    env: Readonly<Record<string, string>>,
    onOutput?: (text: string, stream: OutputStream) => void,
  ): Promise<ProcessGroup> {
    const cwd = resolve(projectRoot, command.cwd ?? "");
    const { listGroup, kill } = this.#options;
    this.#removeHooks ??= this.#addHooks(this.#options.processRef ?? process);
    try {
      this.#group = await ProcessGroup.spawn({
        command: command.command,
        args: command.args,
        cwd,
        env,
        listGroup,
        kill,
        onOutput: (text, stream) => {
          this.#write(text);
          onOutput?.(text, stream);
        },
      });
    } catch (err) {
      // A missing cwd is reported as if the command were missing: name both.
      throw new SpawnError(
        `${name} in ${JSON.stringify(cwd)}: ${(err as Error).message}`,
      );
    }
    this.#outcome = null;
    return this.#group;
  }

  #addHooks(target: ProcessHookTarget): () => void {
    const onHangUp = () => {
      this.#interrupt("SIGKILL");
      yieldSignal(target, "SIGHUP", onHangUp);
    };
    return addProcessHooks(target, {
      SIGINT: () => this.#interrupt("SIGTERM"),
      SIGTERM: () => this.#interrupt("SIGTERM"),
      SIGHUP: onHangUp,
      exit: () => this.#interrupt("SIGKILL"),
    });
  }

  #interrupt(signal: NodeJS.Signals): void {
    const group = this.#group;
    // A command that crashed earlier can leave children to signal.
    const running = group?.exited === null;
    if (group?.signalNow(signal) && running) this.#interrupted = group;
  }

  async #terminate(limits: {
    termTimeoutMs: number;
    killTimeoutMs: number;
  }): Promise<TerminateOutcome> {
    if (this.#group === null) return "gone";
    const outcome = await this.#group.terminate(limits);
    this.#outcome = outcome;
    if (outcome === "gone") this.#group = null;
    return outcome;
  }

  /** Leave nothing of ours running after a failed start, or say what is. */
  async #abandonStart(cause: Error): Promise<SpawnError> {
    const { finishTimeoutMs } = this.#limits;
    let reason = cause.message;
    if (this.#group !== null) {
      const { pid } = this.#group;
      // A build's leftovers already had their chance to end.
      const outcome =
        this.#outcome ??
        (await this.#terminate({
          termTimeoutMs: finishTimeoutMs,
          killTimeoutMs: finishTimeoutMs,
        }));
      if (outcome !== "gone") reason += `; ${describeLeftover(pid, outcome)}`;
    }
    this.#write(`\ntauri spawn: ${reason}\n`, false);
    await this.#letGo();
    this.#release();
    return new SpawnError(
      `tauri spawn: ${reason}; log: ${this.logPath}${this.#outputTail()}`,
      { cause },
    );
  }

  async #finish(bounds: FinishBounds): Promise<void> {
    const fail = (reason: string) => {
      this.#release();
      return new SpawnError(
        `tauri spawn finish: ${reason}; log: ${this.logPath}`,
      );
    };
    const pid = this.#group?.pid;
    const ownExit = this.#group?.exited ?? null;
    // A build is not the app, and its own failure already spoke of it.
    if (ownExit !== null && pid === this.#appPid && this.#interrupted !== this.#group) {
      await this.#group?.exit; // The end of its output can still be on the way.
      this.#warn(
        `tauri spawn finish: the app (pid ${pid}) had already exited on its own (${describeExit(ownExit)}); log: ${this.logPath}`,
        this.#outputTail(),
      );
    }
    const outcome = await this.#terminate({
      termTimeoutMs: bounds.termMs,
      killTimeoutMs: bounds.killMs,
    });
    await this.#letGo();
    if (outcome !== "gone") throw fail(describeLeftover(pid, outcome));
    // An app that never became ready never owned the ports.
    const bound = this.#ready
      ? await portsStillBound(this.#ports, bounds.portsMs)
      : [];
    if (bound.length > 0) {
      throw fail(
        `ports still in use after the app (pid ${pid}) ended: ${formatPorts(bound)}; a process it started may still be running`,
      );
    }
    this.#release();
  }

  /** `detail` is what the log has already. */
  #warn(message: string, detail = ""): void {
    this.#write(`\n${message}\n`, false);
    this.#options.onWarning?.(message + detail);
  }

  #outputTail(): string {
    return `\n--- output tail ---\n${this.#tail || "(no output)"}`;
  }

  #write(text: string, keep = true): void {
    if (keep) this.#tail = (this.#tail + text).slice(-TAIL_LIMIT);
    if (this.#log === null) return;
    try {
      appendFileSync(this.#log, text);
    } catch (err) {
      // A full disk must not stop the run, nor hide the reason for a failure.
      this.#closeLog();
      this.#tail = `${this.#tail}\n${(err as Error).message}\n`;
    }
  }

  #closeLog(): void {
    if (this.#log !== null) closeSync(this.#log);
    this.#log = null;
  }

  /** The hooks stay while a group of ours may still be running. */
  #release(): void {
    this.#closeLog();
    if (this.#group !== null) return;
    this.#removeHooks?.();
    this.#removeHooks = null;
  }
}

function portInUse(port: LifecyclePort): SpawnError {
  return new SpawnError(
    `port ${formatPorts([port])} is already in use; refusing to drive an app this run did not start`,
  );
}

function openBridge(bridge: LifecyclePort): string {
  return `the bridge listens on ${formatPorts([bridge])}: it runs JavaScript for whoever connects, so the app must use bind_address("127.0.0.1")`;
}

function describeExit({ code, signal }: ProcessExit): string {
  return signal === null ? `exit code ${code}` : `signal ${signal}`;
}

function describeLeftover(
  pid: number | undefined,
  outcome: Exclude<TerminateOutcome, "gone">,
): string {
  return outcome === "survived"
    ? `process group ${pid} is still alive after SIGKILL`
    : `process group ${pid} could not be proved to belong to this run, so nothing was signalled from then on; it may still be running`;
}

function definedEntries(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
}

function resolveAppEnv(
  { env }: TauriAppOptions,
  run: { readonly dataDir: string; readonly bridgePort: number },
): Readonly<Record<string, string>> {
  if (typeof env !== "function") return env ?? {};
  let result: unknown;
  try {
    result = env(run);
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    throw new SpawnError(`tauri({ app.env }) threw: ${detail}`, { cause });
  }
  // A promise has no entries of its own and would pass for an empty record.
  if (
    !isStringRecord(result) ||
    Object.prototype.toString.call(result) !== "[object Object]"
  ) {
    throw new SpawnError("tauri({ app.env }) must return a record of strings");
  }
  const refusal = portVariableRefusal(result);
  if (refusal !== undefined) throw new SpawnError(`tauri({ app.env }) ${refusal}`);
  return { ...result };
}

/**
 * Reports the first complete bridge line. One buffer per stream, so that the
 * other stream's output cannot break the line.
 */
function watchBridgeLine(
  onLine: (address: LifecyclePort) => void,
): (text: string, stream: OutputStream) => void {
  const pending = { stdout: "", stderr: "" };
  return (text, stream) => {
    const lines = (pending[stream] + text).split("\n");
    // The end of a long line is enough: the match is anchored there.
    pending[stream] = lines.pop()!.slice(-TAIL_LIMIT);
    for (const line of lines) {
      const match = BRIDGE_LINE.exec(line.trimEnd());
      if (match !== null) onLine({ host: match[1]!, port: Number(match[2]) });
    }
  };
}
