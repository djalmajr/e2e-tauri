import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import * as net from "node:net";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EngineError } from "e2e/engine";
import {
  tauri,
  type TauriAppOptions,
  type TauriAppRun,
  type TauriCommand,
} from "../src/index.ts";
import { ManagedApp, type ManagedAppOptions } from "../src/managed-app.ts";
import { listProcessGroup, ProcessGroup } from "../src/process-group.ts";
import * as teardown from "../src/teardown.ts";
import { isPortFree } from "../src/teardown.ts";
import { freePort } from "./free-port.ts";

/**
 * Every fake command runs in the project root by default and appends
 * "<name> <pid>" to `started`, which shows what ran and what must be dead.
 */
const python = (name: string, body: string): TauriCommand => ({
  command: "python3",
  args: [
    "-c",
    `
import os, signal, socket, subprocess, sys, time
def started(name, pid):
    with open("started", "a") as f:
        f.write(f"{name} {pid}\\n")
def line(host, port):
    return f"[MCP][WS_SERVER][INFO] WebSocket server listening on: {host}:{port}"
started(${JSON.stringify(name)}, os.getpid())
${body}
`,
  ],
});

const LISTEN = `
port = int(os.environ["TAURI_MCP_BRIDGE_PORT"])
server = socket.socket()
server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
server.bind(("127.0.0.1", port))
server.listen()
`;
const UP = `${LISTEN}
print(line("127.0.0.1", port), flush=True)
`;
/** Answers as the WebDriver plugin does. It prints `line` first, or nothing. */
const webdriver = (line = "None") => `
import http.server, socketserver, threading
said = ${line}
class Status(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if said:
            print(said, flush=True)
            time.sleep(0.3)
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b'{"value":{"ready":false,"message":"waiting for webview initialization"}}')
    def log_message(self, *args):
        pass
port = int(os.environ["TAURI_WEBDRIVER_PORT"])
# Not HTTPServer: before it listens, it asks the network for the name of the machine.
server = socketserver.TCPServer(("127.0.0.1", port), Status)
threading.Thread(target=server.serve_forever, daemon=True).start()
`;
/** Where the bridge goes when WebDriver has the port. */
const NEXT_PORT = 'int(os.environ["TAURI_WEBDRIVER_PORT"]) + 1';
const HOLD = "time.sleep(60)\n";
const IGNORE_TERM = "signal.signal(signal.SIGTERM, signal.SIG_IGN)\n";
const CHILD = `
child = subprocess.Popen(["sleep", "60"])
started("child", child.pid)
`;

let root = "";
let bridgePort = 0;
let testStarted = 0;
const servers: Server[] = [];

beforeEach(async () => {
  testStarted = Date.now();
  root = realpathSync(mkdtempSync(join(tmpdir(), "e2e-tauri-app-")));
  bridgePort = await freePort();
});

/** Also the proof, in every test, that no command outlives it. */
afterEach(async () => {
  for (const server of servers.splice(0)) server.close();
  const left: string[] = [];
  for (const entry of startedEntries()) {
    if (await waitUntil(() => !running(entry.pid), 1_000)) continue;
    left.push(entry.name);
    // Ours only if it started during this test: the PID may be reused.
    if (startOf(entry.pid) >= testStarted - 1_000) process.kill(entry.pid, "SIGKILL");
  }
  rmSync(root, { recursive: true, force: true });
  expect(left).toEqual([]);
});

function startedEntries(): { name: string; pid: number }[] {
  const file = join(root, "started");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .slice(0, -1)
    .map((text) => {
      const [name, pid] = text.split(" ");
      return { name: name!, pid: Number(pid) };
    });
}
const startedNames = () => startedEntries().map(({ name }) => name);
const pidOf = (name: string) =>
  startedEntries().find((entry) => entry.name === name)?.pid ?? 0;

function ps(pid: number, field: string): string {
  try {
    return execFileSync("ps", ["-p", String(pid), "-o", `${field}=`], {
      encoding: "utf8",
      env: { ...process.env, LC_ALL: "C" },
    }).trim();
  } catch {
    return "";
  }
}
/** False for a zombie too: an orphan may wait a moment to be reaped. */
const running = (pid: number) => !["", "Z"].includes(ps(pid, "stat").slice(0, 1));
const startOf = (pid: number) => Date.parse(ps(pid, "lstart"));

async function waitUntil(predicate: () => boolean, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) await Bun.sleep(20);
  return predicate();
}

async function listen(port = 0, host = "127.0.0.1"): Promise<number> {
  const server = createServer((socket) => socket.destroy());
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  return (server.address() as { port: number }).port;
}

const hasIpv6 = await listen(0, "::1").then(
  () => true,
  () => false,
);
for (const server of servers.splice(0)) server.close();

// Compiled inside the project, where the package's imports resolve.
const project = join(import.meta.dir, "..");
const dist = join(project, ".tmp", `test-dist-${process.pid}`);

beforeAll(() => {
  execFileSync(
    process.execPath,
    [
      join(project, "node_modules/typescript/bin/tsc"),
      "-p",
      join(project, "tsconfig.build.json"),
      "--outDir",
      dist,
    ],
    { stdio: "inherit" },
  );
}, 60_000);
afterAll(() => rmSync(dist, { recursive: true, force: true }));

/** The engine as the runner uses it, with nothing but `app` in its config. */
function openEngine(app: TauriAppOptions, startTimeoutMs = 10_000) {
  const engine = tauri({
    bridgePort,
    expectedTitle: "Sample App (e2e)",
    ready: "true",
    startTimeoutMs,
    app,
  });
  const logs: string[] = [];
  const log = (line: string) => logs.push(line);
  return {
    logs,
    prepare: (
      signal = new AbortController().signal,
      env: Record<string, string> = {},
    ) =>
      engine.prepare!({ projectRoot: root, slots: 1, env, signal, log } as never),
    finish: (timeoutMs = 5_000) =>
      engine.finish!({ timeoutMs, log } as never) as Promise<void>,
  };
}

async function failure(promise: unknown): Promise<EngineError> {
  const error = await Promise.resolve(promise).then(
    () => null,
    (err: unknown) => err,
  );
  expect(error).toBeInstanceOf(EngineError);
  return error as EngineError;
}

const runDirs = () => {
  const base = join(root, ".tmp/e2e-tauri");
  return existsSync(base) ? readdirSync(base).map((name) => join(base, name)) : [];
};

describe("an app opened by the engine", () => {
  test("builds in order, opens, and finish ends it with its child", async () => {
    let run: TauriAppRun | undefined;
    let dataAtCall: string[] | undefined;
    const { logs, prepare, finish } = openEngine({
      build: [
        python("first", `time.sleep(0.2); print("built 1", flush=True)`),
        python("second", `print("built 2", file=sys.stderr, flush=True)`),
      ],
      ...python("app", `print("data", os.environ["DATA"], flush=True)\n${CHILD}${UP}${HOLD}`),
      env: (given) => {
        run = given;
        dataAtCall = readdirSync(given.dataDir);
        return { DATA: given.dataDir };
      },
    });
    await prepare();
    expect(startedNames()).toEqual(["first", "second", "app", "child"]);
    const [runDir] = runDirs();
    expect(run).toEqual({ dataDir: join(runDir!, "data"), bridgePort });
    expect(dataAtCall).toEqual([]);
    expect(logs.join("\n")).toContain(`pid ${pidOf("app")}`);
    expect(await isPortFree("127.0.0.1", bridgePort)).toBe(false);
    await finish();
    expect(running(pidOf("app"))).toBe(false);
    expect(running(pidOf("child"))).toBe(false);
    expect(await isPortFree("127.0.0.1", bridgePort)).toBe(true);
    const log = readFileSync(join(runDir!, "run.log"), "utf8");
    expect(log).toMatch(
      new RegExp(`^built 1\\nbuilt 2\\ndata .*\\n.*listening on: 127.0.0.1:${bridgePort}\\n$`),
    );
    expect(logs).toHaveLength(1); // A clean end has nothing to report.
  }, 20_000);

  test("env: process, run, then command; the port is for the app alone", async () => {
    const show = `
with open("env-" + str(len(os.listdir("."))), "w") as f:
    f.write(" ".join(str(os.environ.get(k)) for k in ["PG_A", "PG_B", "PG_C", "TAURI_WEBDRIVER_PORT", "TAURI_MCP_BRIDGE_PORT"]))
`;
    Object.assign(process.env, {
      PG_A: "process",
      PG_B: "process",
      PG_C: "process",
      TAURI_WEBDRIVER_PORT: "1",
      TAURI_MCP_BRIDGE_PORT: "1",
    });
    try {
      const { prepare, finish } = openEngine({
        build: [{ ...python("build", show), env: { PG_C: "build" } }],
        ...python("app", show + UP + HOLD),
        env: { PG_C: "app" },
      });
      await prepare(undefined, { PG_B: "run", PG_C: "run" });
      await finish();
    } finally {
      for (const key of ["PG_A", "PG_B", "PG_C", "TAURI_WEBDRIVER_PORT", "TAURI_MCP_BRIDGE_PORT"]) {
        delete process.env[key];
      }
    }
    const files = readdirSync(root).filter((name) => name.startsWith("env-")).sort();
    expect(files.map((name) => readFileSync(join(root, name), "utf8"))).toEqual([
      "process run build None None",
      `process run app ${bridgePort} ${bridgePort}`,
    ]);
  }, 20_000);

  test("a relative cwd is resolved against the project root", async () => {
    mkdirSync(join(root, "one"));
    mkdirSync(join(root, "two"));
    const { prepare, finish } = openEngine({
      build: [{ ...python("build", ""), cwd: "one" }],
      ...python("app", UP + HOLD),
      cwd: "two",
    });
    await prepare();
    await finish();
    expect(readFileSync(join(root, "one/started"), "utf8")).toStartWith("build ");
    expect(readFileSync(join(root, "two/started"), "utf8")).toStartWith("app ");
  }, 20_000);

  test("two runs at once do not share a directory", async () => {
    const engines = [1, 2].map(() =>
      openEngine({ build: [python("build", "sys.exit(3)")], command: "true" }),
    );
    setSystemTime(new Date("2026-01-02T03:04:05.678Z")); // The same instant.
    try {
      await Promise.all(engines.map(({ prepare }) => failure(prepare())));
    } finally {
      setSystemTime();
    }
    expect(runDirs()).toHaveLength(2);
  }, 20_000);
});

describe("ports", () => {
  test("a busy port before the build runs nothing", async () => {
    await listen(bridgePort);
    const { prepare, finish } = openEngine({
      build: [python("build", "")],
      ...python("app", UP + HOLD),
    });
    const error = await failure(prepare());
    expect(error.code).toBe("INVALID_STATE");
    expect(error.message).toContain(
      `port 127.0.0.1:${bridgePort} is already in use; refusing to drive an app this run did not start`,
    );
    await finish();
    expect(startedNames()).toEqual([]);
  }, 20_000);

  for (const host of hasIpv6 ? ["127.0.0.1", "::1"] : ["127.0.0.1"]) {
    test(`an extra port busy on ${host} alone runs nothing`, async () => {
      const extra = await listen(0, host);
      const { prepare } = openEngine({ ...python("app", UP + HOLD), ports: [extra] });
      expect((await failure(prepare())).message).toContain(
        `port ${host}:${extra} is already in use`,
      );
      expect(startedNames()).toEqual([]);
    }, 20_000);
  }

  test("a port taken during the build keeps the app closed", async () => {
    const { prepare } = openEngine({
      build: [
        python("build", `while not os.path.exists("go"): time.sleep(0.02)`),
      ],
      ...python("app", UP + HOLD),
    });
    const preparing = failure(prepare());
    expect(await waitUntil(() => pidOf("build") > 0)).toBe(true);
    await listen(bridgePort);
    writeFileSync(join(root, "go"), "");
    expect((await preparing).message).toContain(
      `port 127.0.0.1:${bridgePort} is already in use`,
    );
    expect(startedNames()).toEqual(["build"]);
  }, 20_000);

  test("a port left in use by an escaped process fails finish, every time", async () => {
    const extra = await freePort();
    const server = `
import socket, time
s = socket.socket()
s.bind(("127.0.0.1", ${extra}))
s.listen()
print("escaped up", flush=True)
time.sleep(60)
`;
    const { prepare, finish } = openEngine({
      ...python(
        "app",
        `
escaped = subprocess.Popen([sys.executable, "-c", ${JSON.stringify(server)}], start_new_session=True, stdout=subprocess.PIPE)
started("escaped", escaped.pid)
escaped.stdout.readline()
${UP}${HOLD}`,
      ),
      ports: [extra],
    });
    await prepare();
    try {
      const first = await finish(2_000).catch((err: unknown) => err);
      expect((first as Error).message).toContain(`127.0.0.1:${extra}`);
      expect((first as Error).message).toContain("run.log");
      expect(await finish(2_000).catch((err: unknown) => err)).toBe(first);
    } finally {
      process.kill(pidOf("escaped"), "SIGKILL");
    }
  }, 20_000);
});

/** The address that a run holds from its first check to its end. */
describe.skipIf(!hasIpv6)("the held port", () => {
  const isHeld = async () => !(await isPortFree("::1", bridgePort));
  const inUse = () =>
    new RegExp(`port (::1|127\\.0\\.0\\.1):${bridgePort} is already in use; refusing to drive an app`);

  test("of two runs that start together, one opens its app, every time", async () => {
    for (let round = 1; round <= 5; round++) {
      const runs = [1, 2].map(() => openEngine(python("app", UP + HOLD)));
      const ends = await Promise.allSettled(runs.map(async ({ prepare }) => prepare()));
      await Promise.all(runs.map(({ finish }) => finish()));
      const refused = ends.flatMap((end) => (end.status === "rejected" ? [end.reason.message] : []));
      expect(refused).toEqual([expect.stringMatching(inUse())]);
      expect(startedNames()).toHaveLength(round);
      expect(await isHeld()).toBe(false);
      // Each has a folder of its own, in the same millisecond too.
      expect(readdirSync(join(root, ".tmp/e2e-tauri"))).toHaveLength(2 * round);
    }
  }, 40_000);

  /** A Node process that opens the app at "open" and ends it at "end", each time. */
  function openRunner() {
    const script = join(root, "racer.mjs");
    writeFileSync(
      script,
      `
import { createInterface } from "node:readline";
import { tauri } from ${JSON.stringify(join(dist, "index.js"))};
const log = () => {};
let engine;
for await (const line of createInterface({ input: process.stdin })) {
  if (line === "end") {
    await engine.finish({ timeoutMs: 5000, log });
    console.log("ended");
    continue;
  }
  engine = tauri({
    bridgePort: ${bridgePort},
    expectedTitle: "Sample App (e2e)",
    ready: "true",
    app: ${JSON.stringify(python("app", UP + HOLD))},
  });
  const signal = new AbortController().signal;
  await engine.prepare({ projectRoot: process.argv[2], slots: 1, env: {}, signal, log }).then(
    () => console.log("opened"),
    (error) => console.log(error.message.split("\\n")[0]),
  );
}
`,
    );
    const runner = Bun.spawn(["node", script, root], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    let text = "";
    void (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of runner.stdout) text += decoder.decode(chunk);
    })();
    let read = 0;
    const lines = () => text.split("\n").slice(0, -1);
    return {
      runner,
      ask: async (what: "open" | "end") => {
        runner.stdin.write(`${what}\n`);
        runner.stdin.flush();
        await waitUntil(() => lines().length > read);
        return lines()[read++] ?? "no answer";
      },
    };
  }

  test("the same for two processes, and the next run can start as soon as one ends", async () => {
    const racers = [openRunner(), openRunner()];
    try {
      for (let round = 1; round <= 5; round++) {
        const said = await Promise.all(racers.map(({ ask }) => ask("open")));
        expect(said.filter((line) => line !== "opened")).toEqual([expect.stringMatching(inUse())]);
        expect(startedNames()).toHaveLength(round);
        expect(await Promise.all(racers.map(({ ask }) => ask("end")))).toEqual(["ended", "ended"]);
      }
    } finally {
      for (const { runner } of racers) runner.kill("SIGKILL");
    }
  }, 60_000);

  test("is free again when the runner is killed", async () => {
    const { runner, ask } = openRunner();
    try {
      expect(await ask("open")).toBe("opened");
      expect(await isHeld()).toBe(true);
    } finally {
      runner.kill("SIGKILL");
      await runner.exited;
      if (pidOf("app") > 0) process.kill(pidOf("app"), "SIGKILL"); // Nobody is left to end it.
    }
    expect(await isHeld()).toBe(false);
    expect(await waitUntil(() => !running(pidOf("app")))).toBe(true);
    const { prepare, finish } = openEngine(python("app", UP + HOLD));
    await prepare();
    await finish();
  }, 30_000);

  test("lasts from the build to the end, and refuses another run meanwhile", async () => {
    const { prepare, finish } = openEngine({
      build: [python("build", `while not os.path.exists("go"): time.sleep(0.02)`)],
      ...python("app", UP + HOLD),
    });
    const preparing = prepare();
    expect(await waitUntil(() => pidOf("build") > 0)).toBe(true);
    const late = openEngine({ build: [python("late", "")], command: "true" });
    expect((await failure(late.prepare())).message).toMatch(inUse());
    await late.finish();
    expect(await isHeld()).toBe(true); // The refused one let go of nothing.
    writeFileSync(join(root, "go"), "");
    await preparing;
    expect(await isHeld()).toBe(true);
    await finish();
    expect(await isHeld()).toBe(false);
    expect(startedNames()).toEqual(["build", "app"]);
  }, 30_000);

  test("is let go by a start that fails, and by one that is cancelled", async () => {
    await failure(openEngine({ build: [python("build", "sys.exit(3)")], command: "true" }).prepare());
    expect(await isHeld()).toBe(false);
    const run = new AbortController();
    const preparing = failure(openEngine(python("app", HOLD)).prepare(run.signal));
    expect(await waitUntil(() => pidOf("app") > 0)).toBe(true);
    expect(await isHeld()).toBe(true);
    run.abort();
    expect((await preparing).code).toBe("CANCELLED");
    expect(await isHeld()).toBe(false);
  }, 30_000);

  test("is not taken for a port of the app in use", async () => {
    const { logs, prepare, finish } = openEngine({ ...python("app", UP + HOLD), ports: [bridgePort] });
    await prepare();
    await finish();
    expect(logs).toHaveLength(1);
  }, 20_000);

  test("closes each connection at once, and keeps no process alive", async () => {
    const module = JSON.stringify(join(dist, "teardown.js"));
    const holder = Bun.spawn(
      ["node", "--input-type=module", "-e", `
import { connect } from "node:net";
const { holdPort } = await import(${module});
await holdPort(${bridgePort});
await new Promise((resolve) => connect(${bridgePort}, "::1").resume().on("close", resolve));
console.log("closed");`],
      { stdout: "pipe", stderr: "inherit" },
    );
    const ended = await Promise.race([holder.exited, Bun.sleep(8_000)]);
    holder.kill("SIGKILL");
    expect(ended).toBe(0);
    expect(await new Response(holder.stdout).text()).toBe("closed\n");
  }, 20_000);

  test("is left to the command of `launch`", async () => {
    const engine = tauri({
      bridgePort,
      expectedTitle: "Sample App (e2e)",
      ready: "true",
      startTimeoutMs: 10_000,
      launch: python(
        "launch",
        `
server = socket.socket(socket.AF_INET6)
server.bind(("::1", ${bridgePort}))
server.listen()
print("E2E_TAURI_READY", flush=True)
${HOLD}`,
      ),
    });
    const info = { projectRoot: root, slots: 1, env: {}, signal: new AbortController().signal, log: () => {} };
    await engine.prepare!(info as never);
    await engine.finish!({ timeoutMs: 5_000, log: () => {} } as never);
  }, 20_000);
});

describe("a computer that cannot hold the port", () => {
  const listenFails = (code: string) =>
    spyOn(net.Server.prototype, "listen").mockImplementation(function (this: Server) {
      queueMicrotask(() => this.emit("error", Object.assign(new Error(`listen ${code}`), { code })));
      return this;
    } as never);

  for (const code of ["EADDRNOTAVAIL", "EAFNOSUPPORT"]) {
    test(`opens the app without IPv6 (${code})`, async () => {
      const listening = listenFails(code);
      const { prepare, finish } = openEngine(python("app", UP + HOLD));
      try {
        await prepare();
        expect(listening).toHaveBeenCalledTimes(1);
      } finally {
        listening.mockRestore();
        await finish();
      }
    }, 20_000);
  }

  test("says why, for any other reason", async () => {
    const listening = listenFails("EACCES");
    try {
      const { prepare } = openEngine(python("app", UP + HOLD));
      expect((await failure(prepare())).message).toContain(
        `cannot hold port ::1:${bridgePort}: listen EACCES`,
      );
      expect(startedNames()).toEqual([]);
    } finally {
      listening.mockRestore();
    }
  }, 20_000);
});

test("a probe that runs out of time does not make a port free", async () => {
  // A socket that never connects, as one whose packets are dropped.
  const connect = spyOn(net, "connect").mockImplementation(
    (() => new net.Socket()) as never,
  );
  try {
    expect(await isPortFree("127.0.0.1", bridgePort, 50)).toBe(false);
    expect(connect).toHaveBeenCalledTimes(1);
  } finally {
    connect.mockRestore();
  }
});

describe("build", () => {
  test("a failing build reports its code and output, and opens no app", async () => {
    const { prepare, finish } = openEngine({
      build: [
        python("build", `print("error: no such crate", flush=True); sys.exit(3)`),
        python("next", ""),
      ],
      ...python("app", UP + HOLD),
    });
    const error = await failure(prepare());
    expect(error.code).toBe("INVALID_STATE");
    expect(error.message).toContain('build[0] "python3" failed (exit code 3)');
    expect(error.message).toContain("error: no such crate");
    expect(error.message).toContain("run.log");
    await finish();
    expect(startedNames()).toEqual(["build"]);
  }, 20_000);

  test("a build killed by a signal fails", async () => {
    const { prepare } = openEngine({
      build: [python("build", "os.kill(os.getpid(), signal.SIGKILL)")],
      ...python("app", UP + HOLD),
    });
    expect((await failure(prepare())).message).toContain("signal SIGKILL");
    expect(startedNames()).toEqual(["build"]);
  }, 20_000);

  test("what a build leaves in its group is ended before the app opens", async () => {
    const { prepare, finish } = openEngine({
      build: [python("build", CHILD)],
      ...python(
        "app",
        `
state = subprocess.run(["ps", "-A", "-o", "pid=", "-o", "stat="], capture_output=True, text=True).stdout
child = [l.split()[1] for l in open("started") if l.startswith("child ")][0]
left = [l for l in state.splitlines() if l.split()[0] == child and not l.split()[1].startswith("Z")]
print("left behind:", len(left), flush=True)
${UP}${HOLD}`,
      ),
    });
    await prepare();
    await finish();
    expect(readFileSync(join(runDirs()[0]!, "run.log"), "utf8")).toContain(
      "left behind: 0\n",
    );
  }, 20_000);

  test("a missing command names itself, its directory and the system error", async () => {
    const { prepare, finish } = openEngine({
      build: [{ command: "no-such-command-e2e-tauri" }],
      command: "true",
    });
    const error = await failure(prepare());
    expect(error.code).toBe("INVALID_STATE");
    expect(error.message).toMatch(/build\[0\] "no-such-command-e2e-tauri".*(ENOENT|not found)/);
    expect(error.message).toContain(root);
    await finish();
  }, 20_000);
});

describe("a WebDriver server", () => {
  test("that answers is readiness, with nothing printed", async () => {
    const { prepare, finish } = openEngine(
      python("app", `time.sleep(0.5)\nopen("up", "w").close()\n${webdriver()}${HOLD}`),
    );
    await prepare();
    expect(existsSync(join(root, "up"))).toBe(true);
    await finish();
  }, 20_000);

  // The bridge leaves a port in use for the next one that is free.
  test("is enough in an app whose bridge went to another port", async () => {
    const { prepare, finish } = openEngine(
      python("app", `print(line("127.0.0.1", ${NEXT_PORT}), flush=True)\n${webdriver()}${HOLD}`),
    );
    const outcome = await Promise.resolve(prepare()).then(() => null, (err: Error) => err);
    await finish();
    expect(outcome).toBeNull();
  }, 20_000);

  test("may come a moment after the bridge says it is on another port", async () => {
    const { prepare, finish } = openEngine(
      python("app", `print(line("127.0.0.1", ${NEXT_PORT}), flush=True)\ntime.sleep(1)\n${webdriver()}${HOLD}`),
    );
    const outcome = await Promise.resolve(prepare()).then(() => null, (err: Error) => err);
    await finish();
    expect(outcome).toBeNull();
  }, 20_000);

  test("does not excuse one that says so while WebDriver is asked", async () => {
    const { prepare } = openEngine(
      python("app", `${webdriver(`line("0.0.0.0", ${NEXT_PORT})`)}${HOLD}`),
    );
    expect((await failure(prepare())).message).toContain('bind_address("127.0.0.1")');
  }, 20_000);

  test("does not hide a bridge that opens to the network later", async () => {
    const { logs, prepare, finish } = openEngine(
      python("app", `${webdriver()}time.sleep(1)\nprint(line("0.0.0.0", port + 1), flush=True)\nopen("said", "w").close()\n${HOLD}`),
    );
    await prepare();
    expect(await waitUntil(() => existsSync(join(root, "said")))).toBe(true);
    await waitUntil(() => logs.length > 1, 2_000);
    await finish();
    expect(logs.join("\n")).toContain('bind_address("127.0.0.1")');
  }, 20_000);

  test("does not excuse a bridge open to the network", async () => {
    const { prepare } = openEngine(
      python("app", `print(line("0.0.0.0", ${NEXT_PORT}), flush=True)\ntime.sleep(1)\n${webdriver()}${HOLD}`),
    );
    expect((await failure(prepare())).message).toContain('bind_address("127.0.0.1")');
  }, 20_000);
});

describe("the bridge line", () => {
  test("another host is refused, with the fix", async () => {
    const { prepare } = openEngine(
      python("app", `${LISTEN}print(line("0.0.0.0", port), flush=True)\n${HOLD}`),
    );
    const error = await failure(prepare());
    expect(error.code).toBe("INVALID_STATE");
    expect(error.message).toContain(`0.0.0.0:${bridgePort}`);
    expect(error.message).toContain('bind_address("127.0.0.1")');
  }, 20_000);

  test("another port is refused, with the fix", async () => {
    const { prepare } = openEngine(
      python("app", `${LISTEN}print(line("127.0.0.1", port + 1), flush=True)\n${HOLD}`),
    );
    const error = await failure(prepare());
    expect(error.code).toBe("INVALID_STATE");
    expect(error.message).toContain(`127.0.0.1:${bridgePort + 1}`);
    expect(error.message).toMatch(/TAURI_MCP_BRIDGE_PORT.*base_port/);
  }, 20_000);

  test("a line without its end is not readiness", async () => {
    const { prepare } = openEngine(
      python("app", `${LISTEN}print(line("127.0.0.1", port), end="", flush=True)\n${HOLD}`),
      1_500,
    );
    const error = await failure(prepare());
    expect(error.code).toBe("INVALID_STATE");
    expect(error.message).toContain("not ready within 1500ms");
  }, 20_000);

  test("a line split around stderr output, after a long unfinished one, is readiness", async () => {
    const { prepare, finish } = openEngine(
      python(
        "app",
        `${LISTEN}
text = line("127.0.0.1", port)
for fd, part in [(1, "x" * 20000), (1, text[:40]), (2, "warning: noise\\n"), (1, text[40:-2]), (2, "more"), (1, text[-2:] + "\\n")]:
    os.write(fd, part.encode())
    time.sleep(0.1)
${HOLD}`,
      ),
    );
    await prepare();
    await finish();
  }, 20_000);

  test("an unfinished line is not kept whole", async () => {
    const { prepare } = openEngine(
      python(
        "app",
        `
os.write(1, (line("", "")[:-1] + "x" * 9000).encode())
time.sleep(0.3)
os.write(1, b":1\\n")
${HOLD}`,
      ),
      1_500,
    );
    // Kept whole, it would be read as a bridge on another port.
    expect((await failure(prepare())).message).toContain("not ready within 1500ms");
  }, 20_000);

  test("a line with nothing listening is not readiness", async () => {
    const { prepare } = openEngine(
      python("app", `print(line("127.0.0.1", ${"os.environ['TAURI_MCP_BRIDGE_PORT']"}), flush=True)\n${HOLD}`),
      1_500,
    );
    expect((await failure(prepare())).message).toContain("not ready within 1500ms");
  }, 20_000);
});

describe("a start that does not complete", () => {
  test("an app that exits first reports its code and output", async () => {
    const { prepare, finish } = openEngine(
      python("app", `${CHILD}print("no display", flush=True); sys.exit(4)`),
    );
    const error = await failure(prepare());
    expect(error.code).toBe("INVALID_STATE");
    expect(error.message).toContain("exit code 4");
    expect(error.message).toContain("no display");
    expect(running(pidOf("child"))).toBe(false);
    await finish();
  }, 20_000);

  test("an app that never prints the line runs out of time", async () => {
    const { prepare, finish } = openEngine(python("app", CHILD + HOLD), 1_500);
    const error = await failure(prepare());
    expect(error.code).toBe("INVALID_STATE");
    expect(error.message).toContain(`WebDriver on 127.0.0.1:${bridgePort}`);
    expect(error.message).toContain(`listening on: 127.0.0.1:${bridgePort}`);
    expect(error.message).toContain("; the usual causes: the plugin is not registered in the app, or the command still compiles, which goes in `build`; log: ");
    expect(startedNames()).toEqual(["app", "child"]);
    expect(startedEntries().filter(({ pid }) => running(pid))).toEqual([]);
    await finish();
  }, 20_000);

  test("an app that is open has 120 s to answer, and after 10 s the run says what it waits for", async () => {
    const { logs, prepare } = openEngine(python("app", HOLD), 600_000);
    const now = performance.now.bind(performance);
    let ahead = 0;
    const clock = spyOn(performance, "now").mockImplementation(() => now() + ahead);
    try {
      let isOver = false;
      const preparing = failure(prepare()).finally(() => (isOver = true));
      expect(await waitUntil(() => pidOf("app") > 0)).toBe(true);
      ahead = 5_000;
      await Bun.sleep(500);
      expect(logs).toEqual([]);
      ahead = 11_000;
      expect(await waitUntil(() => logs.length > 0)).toBe(true);
      ahead = 110_000;
      await Bun.sleep(500);
      expect(logs).toEqual([
        expect.stringContaining(`still waiting for the app to answer WebDriver on 127.0.0.1:${bridgePort}`),
      ]);
      expect(isOver).toBe(false);
      ahead = 121_000;
      expect(await waitUntil(() => isOver)).toBe(true);
      const { message } = await preparing;
      expect(message).toContain("not ready within 120000ms of opening, while waiting for the app to answer WebDriver");
      expect(message).toContain("; the usual causes: the plugin is not registered in the app, or the command still compiles, which goes in `build`; log: ");
      expect(message).toEndWith("(no output)"); // What the run said is not of the app.
    } finally {
      clock.mockRestore();
    }
  }, 40_000);

  test("a build that takes too long does not blame the plugin", async () => {
    const { prepare } = openEngine({ build: [python("build", HOLD)], command: "true" }, 1_500);
    const { message } = await failure(prepare());
    expect(message).toContain("not ready within 1500ms, while running build[0]");
    expect(message).not.toContain("plugin");
  }, 20_000);

  test("builds and start share one time limit", async () => {
    const LIMIT = 60_000;
    const { prepare } = openEngine({ build: [python("build", "pass")], ...python("app", HOLD) }, LIMIT);
    const real = setTimeout;
    const ends: (() => void)[] = [];
    // The test says when the time is over, so that no computer is too slow for it.
    const timers = spyOn(globalThis, "setTimeout").mockImplementation(((what: () => void, ms?: number, ...args: []) => {
      if (ms === LIMIT) ends.push(what);
      return real(what, ms, ...args);
    }) as typeof setTimeout);
    try {
      const preparing = failure(prepare());
      expect(await waitUntil(() => startedNames().includes("app"))).toBe(true);
      expect(ends).toHaveLength(1);
      ends[0]!();
      expect((await preparing).message).toContain(`not ready within ${LIMIT}ms`);
      expect(startedNames()).toEqual(["build", "app"]);
    } finally {
      timers.mockRestore();
    }
  }, 20_000);

  for (const [when, app] of [
    ["the build", { build: [python("target", CHILD + HOLD)], command: "true" }],
    ["the wait", python("target", CHILD + HOLD)],
  ] as const) {
    test(`cancelling during ${when} leaves nothing running`, async () => {
      const { prepare, finish } = openEngine(app);
      const run = new AbortController();
      const preparing = failure(prepare(run.signal));
      expect(await waitUntil(() => pidOf("child") > 0)).toBe(true);
      const cancelledAt = performance.now();
      run.abort();
      expect((await preparing).code).toBe("CANCELLED");
      expect(performance.now() - cancelledAt).toBeLessThan(5_000); // Not the time limit.
      expect(startedNames()).toEqual(["target", "child"]);
      expect(startedEntries().filter(({ pid }) => running(pid))).toEqual([]);
      await finish();
    }, 20_000);
  }

  test("a run already cancelled starts nothing", async () => {
    const { prepare } = openEngine(python("app", UP + HOLD));
    expect((await failure(prepare(AbortSignal.abort()))).code).toBe("CANCELLED");
    expect(startedNames()).toEqual([]);
    expect(runDirs()).toEqual([]);
  });

  for (const [name, env, message] of [
    ["throws", () => { throw new Error("no profile"); }, /threw: no profile/],
    ["returns a promise", async () => ({}), /must return a record of strings/],
    ["returns a number value", () => ({ A: 1 }), /must return a record of strings/],
    ["returns nothing", () => undefined, /must return a record of strings/],
    ["sets the bridge port", () => ({ TAURI_MCP_BRIDGE_PORT: "1" }), /TAURI_MCP_BRIDGE_PORT.*bridgePort/],
    ["sets the WebDriver port", () => ({ TAURI_WEBDRIVER_PORT: "1" }), /TAURI_WEBDRIVER_PORT.*bridgePort/],
  ] as const) {
    test(`an env function that ${name} is refused before anything runs`, async () => {
      const { prepare } = openEngine({
        build: [python("build", "")],
        ...python("app", UP + HOLD),
        env: env as never,
      });
      const error = await failure(prepare());
      expect(error.code).toBe("INVALID_STATE");
      expect(error.message).toMatch(message);
      expect(startedNames()).toEqual([]);
    });
  }
});

describe("finish", () => {
  test("an app that ignores SIGTERM is dead within a 3000ms budget", async () => {
    const { prepare, finish } = openEngine(python("app", IGNORE_TERM + UP + HOLD));
    await prepare();
    const begun = performance.now();
    await finish(3_000);
    expect(performance.now() - begun).toBeLessThan(3_000);
    expect(running(pidOf("app"))).toBe(false);
  }, 20_000);

  test("a tiny budget still ends the app", async () => {
    const { prepare, finish } = openEngine(python("app", IGNORE_TERM + UP + HOLD));
    await prepare();
    await finish(10);
    expect(running(pidOf("app"))).toBe(false);
  }, 20_000);

  test("an app that had already exited is a warning with its code and the end of its output", async () => {
    const spawned = spyOn(ProcessGroup, "spawn");
    const { logs, prepare, finish } = openEngine(
      python(
        "app",
        // Its last words come after it ends, from a process that it opened.
        `import subprocess
subprocess.Popen([sys.executable, "-c", """import os, time
while not os.path.exists("say"): time.sleep(0.01)
print("panicked at main.rs", flush=True)"""])
${UP}while not os.path.exists("go"): time.sleep(0.02)
sys.exit(9)`,
      ),
    );
    await prepare();
    const group = (await spawned.mock.results.at(-1)!.value) as ProcessGroup;
    spawned.mockRestore();
    writeFileSync(join(root, "go"), "");
    expect(await waitUntil(() => group.exited !== null)).toBe(true);
    const log = () => readFileSync(join(runDirs()[0]!, "run.log"), "utf8");
    // However slow this computer is, `exit` comes after them.
    const exit = group.exit.then(async (info) => (await waitUntil(() => log().includes("panicked")), info));
    Object.defineProperty(group, "exit", { value: exit });
    const finished = finish();
    writeFileSync(join(root, "say"), "");
    await finished;
    expect(logs.at(-1)).toMatch(
      /already exited on its own \(exit code 9\); log: .*\n--- output tail ---\n[^]*panicked at main\.rs\n$/,
    );
    expect(log().match(/panicked/g)).toHaveLength(1); // It was there already.
  }, 20_000);
});

describe("ManagedApp", () => {
  function managed(app: TauriAppOptions, extra: Partial<ManagedAppOptions> = {}) {
    const emitter = new EventEmitter();
    const warnings: string[] = [];
    const hooks = () =>
      ["SIGINT", "SIGTERM", "SIGHUP", "exit"].map((event) => emitter.listenerCount(event));
    const instance = new ManagedApp({
      app,
      projectRoot: root,
      runDir: join(root, "run"),
      bridgePort,
      startTimeoutMs: 10_000,
      processRef: emitter,
      onWarning: (message) => warnings.push(message),
      ...extra,
    });
    return { instance, emitter, hooks, warnings };
  }
  const ALL_HOOKS = [1, 1, 1, 1];
  const NO_HOOKS = [0, 0, 0, 0];

  for (const [name, left, message] of [
    ["unproven", "stranger", /could not be proved to belong to this run.*nothing was signalled/],
    ["surviving", "immortal", /still alive after SIGKILL/],
  ] as const) {
    test(`finish rejects a group that is ${name}`, async () => {
      let fake = false;
      const signals: string[] = [];
      const { instance, hooks } = managed(python("app", UP + HOLD), {
        listGroup: (pgid) =>
          fake && left === "stranger"
            ? [{ pid: pgid, startTime: "another", zombie: false }]
            : listProcessGroup(pgid),
        kill: (_pid, signal) => {
          signals.push(signal); // Never delivered.
        },
      });
      const { pid } = await instance.start();
      expect(instance.pid).toBe(pid);
      fake = true;
      const error = await instance
        .finish({ timeoutMs: 1_500 })
        .catch((err: unknown) => err as Error);
      process.kill(-pid, "SIGKILL");
      expect(hooks()).toEqual(ALL_HOOKS); // It may still be running.
      expect((error as Error).message).toMatch(message);
      expect((error as Error).message).toContain(String(pid));
      expect((error as Error).message).toContain(instance.logPath);
      expect(signals).toEqual(left === "stranger" ? [] : ["SIGTERM", "SIGKILL"]);
    }, 20_000);
  }

  test("hooks last from the first build to the end of the app", async () => {
    const { instance, hooks } = managed({
      build: [python("build", `while not os.path.exists("go"): time.sleep(0.02)`)],
      ...python("app", UP + HOLD),
    });
    expect(hooks()).toEqual(NO_HOOKS);
    const starting = instance.start();
    expect(await waitUntil(() => pidOf("build") > 0)).toBe(true);
    expect(hooks()).toEqual(ALL_HOOKS);
    writeFileSync(join(root, "go"), "");
    await starting;
    expect(hooks()).toEqual(ALL_HOOKS);
    await instance.finish();
    expect(hooks()).toEqual(NO_HOOKS);
  }, 20_000);

  test("a failed start removes the hooks", async () => {
    const { instance, hooks } = managed({
      build: [python("build", "sys.exit(3)")],
      command: "true",
    });
    await expect(instance.start()).rejects.toThrow("exit code 3");
    expect(hooks()).toEqual(NO_HOOKS);
  }, 20_000);

  test("a build leftover that cannot be ended fails the start", async () => {
    let listing = 0;
    const { instance, warnings } = managed(
      { build: [python("build", CHILD)], ...python("app", UP + HOLD) },
      {
        // Once the command is gone, its child is never the same one twice.
        listGroup: (pgid) =>
          listProcessGroup(pgid)?.some(({ pid }) => pid === pgid)
            ? listProcessGroup(pgid)
            : [{ pid: pgid, startTime: String(listing++), zombie: false }],
      },
    );
    try {
      await expect(instance.start()).rejects.toThrow(
        /build\[0\] "python3" may have left processes running.*could not be proved/,
      );
      expect(startedNames()).toEqual(["build", "child"]);
      await expect(instance.finish({ timeoutMs: 300 })).rejects.toThrow("could not be proved");
      expect(warnings).toEqual([]); // The build that ended is not "the app".
    } finally {
      process.kill(pidOf("child"), "SIGKILL");
    }
  }, 20_000);

  test("an app that exits while its port is confirmed is not ready", async () => {
    const probe = spyOn(teardown, "probePort");
    const { instance } = managed(
      python(
        "app",
        `${UP}while not os.path.exists("go"): time.sleep(0.02)\nsys.exit(6)`,
      ),
    );
    probe.mockImplementation(async ({ port }) => {
      if (!startedNames().includes("app")) return "free";
      expect(port).toBe(bridgePort);
      writeFileSync(join(root, "go"), "");
      expect(await waitUntil(() => !running(pidOf("app")))).toBe(true);
      await Bun.sleep(100);
      return "open"; // Someone else took the port.
    });
    try {
      await expect(instance.start()).rejects.toThrow("exit code 6");
    } finally {
      probe.mockRestore();
    }
  }, 20_000);

  test("the time limit's timer ends with the start", async () => {
    const { setTimeout: set, clearTimeout: clear } = globalThis;
    const limits = new Set<unknown>();
    globalThis.setTimeout = ((run: () => void, ms?: number) => {
      const timer = set(run, ms);
      if (ms === 54_321) limits.add(timer);
      return timer;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((timer: Timer) => {
      if (limits.delete(timer)) cleared++;
      clear(timer);
    }) as typeof clearTimeout;
    let cleared = 0;
    try {
      const { instance } = managed(python("app", UP + HOLD), { startTimeoutMs: 54_321 });
      await instance.start();
      expect([cleared, limits.size]).toEqual([1, 0]);
      await instance.finish();
    } finally {
      globalThis.setTimeout = set;
      globalThis.clearTimeout = clear;
    }
  }, 20_000);

  for (const event of ["SIGINT", "SIGTERM"]) {
    test(`${event} sends SIGTERM to the app and its child`, async () => {
      const { instance, emitter, warnings } = managed(
        python(
          "app",
          `
def bye(*_):
    print("CLEAN EXIT", flush=True)
    os._exit(0)
signal.signal(signal.SIGTERM, bye)
${CHILD}${UP}${HOLD}`,
        ),
      );
      await instance.start();
      emitter.emit(event);
      expect(
        await waitUntil(() => !running(pidOf("app")) && !running(pidOf("child"))),
      ).toBe(true);
      await Bun.sleep(50);
      await instance.finish();
      const log = readFileSync(instance.logPath, "utf8");
      expect(log).toContain("CLEAN EXIT");
      // It was us who ended it.
      expect(log).not.toContain("on its own");
      expect(warnings).toEqual([]);
    }, 20_000);
  }

  test("an app that crashed before the interruption is still a warning", async () => {
    // Its child is left for the hook to signal.
    const { instance, emitter, warnings } = managed(
      python(
        "app",
        `${CHILD}${UP}while not os.path.exists("go"): time.sleep(0.02)\nsys.exit(9)`,
      ),
    );
    await instance.start();
    writeFileSync(join(root, "go"), "");
    expect(await waitUntil(() => !running(pidOf("app")))).toBe(true);
    await Bun.sleep(50);
    emitter.emit("SIGINT");
    expect(await waitUntil(() => !running(pidOf("child")))).toBe(true);
    await instance.finish();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("already exited on its own (exit code 9)");
  }, 20_000);

  test("the exit hook kills an app that ignores SIGTERM", async () => {
    const { instance, emitter } = managed(python("app", IGNORE_TERM + UP + HOLD));
    await instance.start();
    emitter.emit("exit");
    expect(await waitUntil(() => !running(pidOf("app")), 2_000)).toBe(true);
    await instance.finish();
  }, 20_000);
});

describe("SIGHUP to the runner alone, as when its terminal closes", () => {
  /** A Node process that opens `ports.length` apps and then waits. */
  async function openRunner(ports: readonly number[], extra = "") {
    const script = join(root, "runner.mjs");
    writeFileSync(
      script,
      `
import { tauri } from ${JSON.stringify(join(dist, "index.js"))};
${extra}
const signal = new AbortController().signal;
const engines = ${JSON.stringify(ports)}.map((bridgePort) => tauri({
  bridgePort,
  expectedTitle: "Sample App (e2e)",
  ready: "true",
  app: ${JSON.stringify(python("app", IGNORE_TERM + UP + HOLD))},
}));
const log = (line) => console.log(line);
for (const engine of engines) {
  await engine.prepare({ projectRoot: ${JSON.stringify(root)}, slots: 1, env: {}, signal, log });
}
console.log("runner ready");
process.stdin.resume();
process.stdin.once("end", async () => {
  for (const engine of engines) await engine.finish({ timeoutMs: 5000, log });
  process.exit(0);
});
`,
    );
    const runner = Bun.spawn(["node", script], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    });
    let text = "";
    void (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of runner.stdout) text += decoder.decode(chunk);
    })();
    const ready = await waitUntil(() => text.includes("runner ready"));
    if (!ready) runner.kill("SIGKILL");
    expect(ready).toBe(true);
    return { runner, output: () => text };
  }

  const appsRunning = () => startedEntries().filter(({ pid }) => running(pid));

  for (const count of [1, 2]) {
    test(`ends ${count} app(s), and the runner by the same signal`, async () => {
      const ports = [bridgePort, await freePort()].slice(0, count);
      const { runner } = await openRunner(ports);
      try {
        expect(appsRunning()).toHaveLength(count);
        runner.kill("SIGHUP");
        await Promise.race([runner.exited, Bun.sleep(5_000)]);
        expect(runner.signalCode).toBe("SIGHUP");
        expect(await waitUntil(() => appsRunning().length === 0, 2_000)).toBe(true);
      } finally {
        runner.kill("SIGKILL");
      }
    }, 20_000);
  }

  test("leaves the runner to its own listener", async () => {
    const { runner, output } = await openRunner(
      [bridgePort],
      `process.on("SIGHUP", () => console.log("listener called"));`,
    );
    try {
      runner.kill("SIGHUP");
      expect(await waitUntil(() => appsRunning().length === 0, 2_000)).toBe(true);
      await Bun.sleep(300);
      expect(runner.exitCode).toBeNull();
      expect(runner.signalCode).toBeNull();
      await runner.stdin.end();
      expect(await runner.exited).toBe(0);
      expect(output().match(/listener called/g)).toHaveLength(1);
      expect(output()).not.toContain("on its own"); // We ended the app.
    } finally {
      runner.kill("SIGKILL");
    }
  }, 20_000);
});
