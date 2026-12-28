/**
 * Runs a command in its own process group and terminates the whole group.
 *
 * A PID is not reused while it is still the id of a group with members, so
 * the group is ours as long as one member recorded earlier (same PID, same
 * start time) is still in it. Without that proof nothing is signalled.
 *
 * Known limit: a descendant that creates another group or session escapes.
 *
 * Windows has no groups. There the command is ended with what it started, and
 * what is left by a command that exited on its own is not looked for.
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { killWindowsTree, ON_WINDOWS, settlesWithin, sleep } from "./teardown.ts";

export interface GroupMember {
  readonly pid: number;
  /** Opaque: compared only for equality. */
  readonly startTime: string;
  readonly zombie: boolean;
}

export interface ProcessExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

export type OutputStream = "stdout" | "stderr";

export type TerminateOutcome = "gone" | "survived" | "unproven";

export interface ProcessGroupOptions {
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  /** Complete environment of the command: nothing else is inherited. */
  readonly env: Readonly<Record<string, string>>;
  /** Receives the output, decoded as UTF-8 and told apart by stream. */
  readonly onOutput?: (text: string, stream: OutputStream) => void;
  /** Members of a group, or null when they cannot be listed. */
  readonly listGroup?: (pgid: number) => readonly GroupMember[] | null;
  readonly kill?: (pid: number, signal: NodeJS.Signals) => void;
}

const POLL_MS = 100;
/** How long `exit` waits for the output to close after the command exits. */
const OUTPUT_GRACE_MS = 250;
const PROC_READINGS = 3;

/**
 * `unlisted`: ours, because the command has not exited, but not listed.
 * `unknown`: not listed after the exit, so a later reading decides.
 */
type GroupState = "live" | "gone" | "unlisted" | "unknown" | "unproven";

const memberKey = (member: GroupMember) => `${member.pid} ${member.startTime}`;

export class ProcessGroup {
  readonly pid: number;
  /**
   * Resolves once the command itself has exited, after its output closed or
   * a short grace: a descendant that inherited the output can hold it open.
   */
  readonly exit: Promise<ProcessExit>;

  readonly #listGroup: (pgid: number) => readonly GroupMember[] | null;
  readonly #kill: (pid: number, signal: NodeJS.Signals) => void;
  #known: ReadonlySet<string> = new Set();
  readonly #output: Readable[] = [];
  #exited: ProcessExit | null = null;
  /** The group emptied and its id may belong to someone else by now. */
  #ended = false;
  #terminating: Promise<TerminateOutcome> | null = null;

  static async spawn(options: ProcessGroupOptions): Promise<ProcessGroup> {
    let child: ChildProcess;
    try {
      child = spawn(options.command, [...(options.args ?? [])], {
        cwd: options.cwd,
        env: { ...options.env },
        // On Windows it would open a console window. `windowsHide` is not the
        // way out: it hides the window of the app too.
        detached: !ON_WINDOWS,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (cause) {
      throw startError(options.command, cause);
    }
    if (child.pid === undefined) {
      const cause = await new Promise<Error>((resolve) => {
        child.once("error", resolve);
      });
      throw startError(options.command, cause);
    }
    return new ProcessGroup(child, child.pid, options);
  }

  private constructor(
    child: ChildProcess,
    pid: number,
    options: ProcessGroupOptions,
  ) {
    this.pid = pid;
    // None is ever listed on Windows: the exit of the command ends the group.
    this.#listGroup = options.listGroup ?? (ON_WINDOWS ? () => [] : listProcessGroup);
    this.#kill =
      options.kill ??
      (ON_WINDOWS
        ? () => killWindowsTree(pid)
        : (target, signal) => process.kill(target, signal));
    for (const name of ["stdout", "stderr"] as const) {
      const stream = child[name];
      if (stream === null) continue;
      forwardText(stream, (text) => options.onOutput?.(text, name));
      this.#output.push(stream);
    }
    this.exit = new Promise((resolve) => {
      child.once("exit", (code, signal) => {
        const info: ProcessExit = { code, signal };
        this.#exited = info;
        this.#recordAtExit();
        const grace = setTimeout(() => resolve(info), OUTPUT_GRACE_MS);
        child.once("close", () => {
          clearTimeout(grace);
          resolve(info);
        });
      });
    });
    this.#record(this.#listGroup(pid));
  }

  get exited(): ProcessExit | null {
    return this.#exited;
  }

  /** Whether a live, non-zombie member remains; null when not known. */
  alive(): boolean | null {
    const state = this.#read();
    if (state === "live") return true;
    return state === "gone" ? false : null;
  }

  /** Synchronous, for exit hooks. False when nothing could be signalled. */
  signalNow(signal: NodeJS.Signals): boolean {
    const state = this.#read();
    return (state === "live" || state === "unlisted") && this.#send(signal);
  }

  #send(signal: NodeJS.Signals): boolean {
    try {
      this.#kill(-this.pid, signal);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ESRCH" || code === "EPERM") return false;
      throw error;
    }
  }

  /**
   * SIGTERM, then SIGKILL, to every member of the group, descendants left
   * behind by the command included. Concurrent calls share one run. Once
   * the group is gone, output still held open is no longer read.
   */
  terminate(options: {
    termTimeoutMs: number;
    killTimeoutMs: number;
  }): Promise<TerminateOutcome> {
    this.#terminating ??= this.#terminate(options).finally(() => {
      this.#terminating = null;
    });
    return this.#terminating;
  }

  async #terminate(options: {
    termTimeoutMs: number;
    killTimeoutMs: number;
  }): Promise<TerminateOutcome> {
    const outcome = await this.#escalate([
      ["SIGTERM", options.termTimeoutMs],
      ["SIGKILL", options.killTimeoutMs],
    ]);
    // Lets the last output arrive and the grace timer finish.
    if (this.#exited !== null) await this.exit;
    if (outcome === "gone") {
      this.#ended = true;
      // The command can be a zombie whose `exit` event is still to come.
      await settlesWithin(this.exit, OUTPUT_GRACE_MS);
      // A descendant that escaped can hold these open and, with them, us.
      for (const stream of this.#output) stream.destroy();
    }
    return outcome;
  }

  async #escalate(
    steps: readonly (readonly [NodeJS.Signals, number])[],
  ): Promise<TerminateOutcome> {
    let state = this.#read();
    for (const [signal, timeoutMs] of steps) {
      if (state === "gone" || state === "unproven") return state;
      let sent = false;
      const deadline = performance.now() + timeoutMs;
      do {
        if (!sent && state !== "unknown") {
          sent = true;
          this.#send(signal);
        }
        const left = deadline - performance.now();
        await sleep(Math.max(0, Math.min(POLL_MS, left)));
        state = this.#read();
        if (state === "gone" || state === "unproven") return state;
      } while (performance.now() < deadline);
    }
    if (state === "unlisted") {
      // The command may have just ended, with its `exit` event on the way.
      await settlesWithin(this.exit, OUTPUT_GRACE_MS);
      state = this.#read();
      if (state === "gone") return state;
      // Windows lists nothing, and a command that has not exited is ours.
      if (ON_WINDOWS && state === "unlisted") return "survived";
    }
    return state === "live" ? "survived" : "unproven";
  }

  #read(): GroupState {
    if (this.#ended) return "gone";
    // kill(-1) reaches every process of the user, and kill(0) our own group.
    if (this.pid <= 1) return "unproven";
    const running = this.#exited === null;
    const members = this.#listGroup(this.pid);
    // A command that has not exited is in its group, whatever a listing says.
    if (running && !members?.length) return "unlisted";
    if (members === null) return "unknown";
    if (members.length === 0) {
      this.#ended = true;
      return "gone";
    }
    // While the command runs its PID cannot be reused, so a first listing
    // that failed at spawn can still be made up for here.
    const proven =
      members.some((member) => this.#known.has(memberKey(member))) ||
      (running && this.#known.size === 0);
    if (!proven) return "unproven";
    this.#record(members);
    return members.some((member) => !member.zombie) ? "live" : "gone";
  }

  /** The PID was released just now: the last listing trusted without proof. */
  #recordAtExit(): void {
    if (this.#ended) return;
    const members = this.#listGroup(this.pid);
    this.#record(members);
    if (members?.length === 0) this.#ended = true;
  }

  #record(members: readonly GroupMember[] | null): void {
    if (members !== null) this.#known = new Set(members.map(memberKey));
  }
}

function startError(command: string, cause: unknown): Error {
  const detail = cause instanceof Error ? cause.message : String(cause);
  return new Error(`cannot start ${command}: ${detail}`, { cause });
}

function forwardText(
  stream: Readable,
  onText: (text: string) => void,
): void {
  const decoder = new StringDecoder("utf8");
  const emit = (text: string) => {
    if (text !== "") onText(text);
  };
  // Read even without a listener: a full pipe would block the command.
  stream.on("data", (chunk: Buffer) => emit(decoder.write(chunk)));
  stream.once("end", () => emit(decoder.end()));
}

/** Members of a process group; null, never [], when they cannot be listed. */
export function listProcessGroup(pgid: number): readonly GroupMember[] | null {
  try {
    return existsSync("/proc/self/stat") ? listFromProc(pgid) : listFromPs(pgid);
  } catch {
    return null;
  }
}

/**
 * /proc is not read at once: a member can fork after the names are listed and
 * exit before its turn, which hides both. So a reading that found nobody alive
 * proves nothing if a process vanished meanwhile. On a busy computer one always
 * does, of whatever program, so the kernel is asked before it is taken again.
 */
function listFromProc(pgid: number): GroupMember[] | null {
  for (let reading = 0; reading < PROC_READINGS; reading++) {
    const { members, vanished } = readProc(pgid);
    if (!vanished || members.some((member) => !member.zombie)) return members;
    if (hasNobody(pgid)) return [];
  }
  return null;
}

/** Signal 0 looks at the whole group at once, zombies too, and sends nothing. */
function hasNobody(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

function readProc(pgid: number): { members: GroupMember[]; vanished: boolean } {
  const members: GroupMember[] = [];
  let vanished = false;
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    let text: string;
    try {
      text = readFileSync(`/proc/${entry}/stat`, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ESRCH") throw error;
      vanished = true;
      continue;
    }
    // The name may hold spaces and parens: fields start after the LAST ")".
    const fields = text.slice(text.lastIndexOf(")") + 1).trim().split(/\s+/);
    const [state, , group] = fields; // Fields 3 and 5 of the file.
    const startTime = fields[19]; // Field 22.
    if (state === undefined || group === undefined || startTime === undefined) {
      throw new Error(`unexpected /proc/${entry}/stat`);
    }
    if (Number(group) !== pgid) continue;
    // A main thread that ended before the others is a "Z" too: count threads.
    const zombie = state === "Z" && Number(fields[17]) <= 1; // Field 20.
    members.push({ pid: Number(entry), startTime, zombie });
  }
  return { members, vanished };
}

function listFromPs(pgid: number): GroupMember[] {
  const output = execFileSync(
    "ps",
    ["-A", "-o", "pid=", "-o", "pgid=", "-o", "stat=", "-o", "lstart="],
    {
      encoding: "utf8",
      env: { ...process.env, LC_ALL: "C" },
      stdio: ["ignore", "pipe", "ignore"],
    },
  );
  const members: GroupMember[] = [];
  for (const line of output.split("\n")) {
    if (line.trim() === "") continue;
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S.*?)\s*$/.exec(line);
    if (match === null) throw new Error("unexpected ps output");
    const [, pid, group, state, startTime] = match as unknown as string[];
    if (Number(group) !== pgid) continue;
    members.push({
      pid: Number(pid),
      startTime: startTime!,
      zombie: state!.startsWith("Z"),
    });
  }
  // The listing always holds at least this process and `ps` itself.
  if (output.trim() === "") throw new Error("empty ps output");
  return members;
}
