/**
 * Any order of opening, cancelling, interrupting and ending an app leaves
 * nothing behind. The processes are real, and so is the time they take: a
 * failure may need more than one replay to show again.
 *
 * As in the CLI, `finish` comes once `start` has settled, whatever it was.
 */
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { SpawnLifecycle } from "../src/lifecycle.ts";
import { ManagedApp } from "../src/managed-app.ts";
import { isPortFree } from "../src/teardown.ts";

type Way = "app" | "launch";
/**
 * What the command does wrong, if anything. "webdriver" is as good as "good":
 * it prints nothing and answers as the WebDriver plugin does.
 */
type Manner = "good" | "webdriver" | "deaf" | "parent" | "quitter" | "mute";
type Act =
  | { op: "start"; way: Way; manner: Manner; builds: number }
  | { op: "abort" }
  | { op: "interrupt"; signal: "SIGINT" | "SIGTERM" }
  | { op: "wait"; ms: number }
  | { op: "quit" }
  /** `again`: one more Ctrl-C, this long after `finish` began. */
  | { op: "end"; again?: number };
interface Ending {
  started: string;
  finished: string;
  /** Running once `start` failed, before `finish`. */
  abandoned: string[];
  alive: string[];
  portFree: boolean;
  listeners: number;
}
interface Snap {
  started: boolean;
  ready: boolean;
  ended: boolean;
}

const base = join(fileURLToPath(new URL("..", import.meta.url)), ".tmp/tear");
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const PRELUDE = `
import os, signal, socket, subprocess, sys, time
def started(name, pid):
    with open("started", "a") as f:
        f.write(f"{name} {pid}\\n")
def answer():
    server.settimeout(0.01)
    try:
        client, _ = server.accept()
        client.recv(1000)
        client.sendall(b'HTTP/1.1 200 OK\\r\\ncontent-length: 24\\r\\nconnection: close\\r\\n\\r\\n{"value":{"ready":true}}')
        client.close()
    except OSError:
        pass
`;
const command = (manner: Manner) => `${PRELUDE}
${manner === "deaf" ? "signal.signal(signal.SIGTERM, signal.SIG_IGN)" : ""}
started("app", os.getpid())
${manner === "parent" ? 'started("child", subprocess.Popen(["sleep", "60"]).pid)' : ""}
port = int(os.environ["TAURI_MCP_BRIDGE_PORT"])
server = socket.socket()
server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
server.bind(("127.0.0.1", port))
server.listen()
${manner === "mute" || manner === "webdriver" ? "" : 'print(f"WebSocket server listening on: 127.0.0.1:{port}", flush=True)'}
${manner === "quitter" ? "sys.exit(4)" : ""}
while not os.path.exists("quit"): ${manner === "webdriver" ? "answer()" : "time.sleep(0.01)"}
sys.exit(9)
`;
const BUILD = `${PRELUDE}
started("build", os.getpid())
started("helper", subprocess.Popen(["sleep", "60"]).pid)
time.sleep(0.03)
`;

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/**
 * Running, and not a stranger that got the same PID: ours are newer than the
 * run. On Linux, `ps` can say that a process started up to 2 s too soon.
 */
function isOurs(pid: number, since: number): boolean {
  try {
    process.kill(pid, 0);
    const [state, ...start] = execFileSync("ps", ["-p", String(pid), "-o", "stat=,lstart="], {
      encoding: "utf8",
      env: { ...process.env, LC_ALL: "C" },
    })
      .trim()
      .split(/\s+/);
    return !state!.startsWith("Z") && Date.parse(start.join(" ")) >= since - 2_500;
  } catch {
    return false;
  }
}

class Run {
  readonly root: string;
  readonly hooks = new EventEmitter();
  readonly #since = Date.now();
  readonly #abort = new AbortController();
  readonly #port: number;
  #app: ManagedApp | SpawnLifecycle | null = null;
  #start: Promise<string> = Promise.resolve("never");
  ready = false;
  ended = false;

  constructor(port: number) {
    this.#port = port;
    mkdirSync(base, { recursive: true });
    this.root = mkdtempSync(join(base, "run-"));
  }

  get started() {
    return this.#app !== null;
  }

  start({ way, manner, builds }: Extract<Act, { op: "start" }>): void {
    const limits = {
      startTimeoutMs: 1_500,
      finishTimeoutMs: 400,
      portFreeTimeoutMs: 1_000,
      processRef: this.hooks,
    };
    const python = (body: string) => ({ command: "python3", args: ["-c", body] });
    this.#app =
      way === "app"
        ? new ManagedApp({
            ...limits,
            app: { ...python(command(manner)), build: Array(builds).fill(python(BUILD)) },
            projectRoot: this.root,
            runDir: join(this.root, "run"),
            bridgePort: this.#port,
          })
        : new SpawnLifecycle({
            ...limits,
            ...python(command(manner)),
            cwd: this.root,
            env: { TAURI_MCP_BRIDGE_PORT: String(this.#port) },
            logFile: join(this.root, "run.log"),
            readyMarker: "WebSocket server listening on",
            ports: [{ host: "127.0.0.1", port: this.#port }],
          });
    this.#start = this.#app.start(this.#abort.signal).then(
      () => {
        this.ready = true;
        return "ready";
      },
      (error: Error) => error.message.split("\n")[0]!,
    );
  }

  abort(): void {
    this.#abort.abort();
  }

  /** The CLI hears of the signal too, and cancels. */
  interrupt(signal: string): void {
    this.hooks.emit(signal);
    this.#abort.abort();
  }

  async end(again?: number): Promise<Ending> {
    const started = await this.#start;
    const abandoned = this.#app === null || started === "ready" ? [] : await this.#left();
    const interrupted = again === undefined ? null : sleep(again).then(() => this.interrupt("SIGINT"));
    const finished = await (this.#app?.finish({ timeoutMs: 3_000 }) ?? Promise.resolve()).then(
      () => "ok",
      (error: Error) => error.message,
    );
    await interrupted;
    this.ended = true;
    return {
      started,
      finished,
      abandoned,
      alive: await this.#left(),
      portFree: await isPortFree("127.0.0.1", this.#port),
      listeners: this.hooks.eventNames().length,
    };
  }

  /** An orphan waits a moment for the system to take it away. */
  async #left(): Promise<string[]> {
    for (let i = 0; i < 25 && this.#alive().length > 0; i++) await sleep(20);
    return this.#alive().map(({ name }) => name);
  }

  #alive(): { name: string; pid: number }[] {
    let text = "";
    try {
      text = readFileSync(join(this.root, "started"), "utf8");
    } catch {
      // Nothing got to say that it started.
    }
    const said = text
      .split("\n")
      .slice(0, -1)
      .map((line) => ({ name: line.split(" ")[0]!, pid: Number(line.split(" ")[1]) }));
    // Ended too soon to say so, it can still be running.
    const pid = this.#app?.pid ?? null;
    if (pid !== null && !said.some((one) => one.pid === pid)) said.push({ name: "command", pid });
    return said.filter((one) => isOurs(one.pid, this.#since));
  }

  async close(): Promise<void> {
    this.abort();
    if (!this.ended) await this.end();
    for (const { pid } of this.#alive()) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // It has just ended.
      }
    }
    rmSync(this.root, { recursive: true, force: true });
  }
}

const lifecycle = host<Run, Act, Ending | null, Snap>({
  open: async () => new Run(await freePort()),
  act: async (run, action) => {
    if (action.op === "end") return run.end(action.again);
    // A round can draw two, and a run opens one app.
    if (action.op === "start" && !run.started) run.start(action);
    if (action.op === "abort") run.abort();
    if (action.op === "interrupt") run.interrupt(action.signal);
    if (action.op === "quit") writeFileSync(join(run.root, "quit"), "");
    if (action.op === "wait") await sleep(action.ms);
    return null;
  },
  observe: (run) => ({ started: run.started, ready: run.ready, ended: run.ended }),
  close: (run) => run.close(),
});

const starts: Choice<Act>[] = (["app", "launch"] as const).flatMap((way) =>
  (["good", "webdriver", "deaf", "parent", "quitter", "mute"] as const)
    // A launch command ends what it started, and prints its marker: that is its part.
    .filter((manner) => way === "app" || (manner !== "parent" && manner !== "webdriver"))
    .flatMap((manner) =>
      (way === "app" ? [0, 1, 2] : [0]).map((builds) =>
        choice<Act>({ op: "start", way, manner, builds }),
      ),
    ),
);

export default test<Act, Record<string, never>, { lifecycle: typeof lifecycle }>({
  id: "lifecycle",
  maxSteps: 7,
  concurrency: 2,
  hosts: { lifecycle },
  state: () => ({}),
  choices(w): Choice<Act>[] {
    const { started, ready, ended } = w.snapshots.lifecycle;
    if (ended) return [];
    if (!started) return [...starts, choice<Act>({ op: "abort" })];
    return [
      ...[0, 5, 30, 60, 120, 250].map((ms) => choice<Act>({ op: "wait", ms }, 2)),
      choice<Act>({ op: "abort" }, 2),
      choice<Act>({ op: "interrupt", signal: "SIGINT" }, 2),
      choice<Act>({ op: "interrupt", signal: "SIGTERM" }),
      choice<Act>({ op: "quit" }, 2),
      choice<Act>({ op: "end" }, 4),
      // Before that, there is nothing left for `finish` to do.
      ...(ready ? [0, 20, 80] : []).map((again) => choice<Act>({ op: "end", again }, 2)),
    ];
  },
  act(w, action) {
    w.hosts.lifecycle.send(action);
  },
  reply(_w, sent, reply) {
    if (sent.action.op !== "end") return;
    const { started, finished, abandoned, alive, portFree, listeners } = reply as Ending;
    const story = `start: ${started}; finish: ${finished}`;
    assert(abandoned.length === 0, "failed-start-leaves-nothing", `${abandoned.join(", ")} still running; ${story}`);
    assert(alive.length === 0, "nothing-left-running", `${alive.join(", ")} still running; ${story}`);
    assert(portFree, "port-free", story);
    assert(listeners === 0, "hooks-removed", `${listeners} left; ${story}`);
    assert(finished === "ok", "finish-succeeds", story);
  },
});
