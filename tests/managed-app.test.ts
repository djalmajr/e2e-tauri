import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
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
import { listProcessGroup } from "../src/process-group.ts";
import { isPortFree } from "../src/teardown.ts";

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

async function freePort(): Promise<number> {
  const port = await listen();
  await new Promise((resolve) => servers.pop()!.close(resolve));
  return port;
}

const hasIpv6 = await listen(0, "::1").then(
  () => true,
  () => false,
);
for (const server of servers.splice(0)) server.close();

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

  test("env: process, run, then command; the bridge port is for the app alone", async () => {
    const show = `
with open("env-" + str(len(os.listdir("."))), "w") as f:
    f.write(" ".join(str(os.environ.get(k)) for k in ["PG_A", "PG_B", "PG_C", "TAURI_MCP_BRIDGE_PORT"]))
`;
    Object.assign(process.env, {
      PG_A: "process",
      PG_B: "process",
      PG_C: "process",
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
      for (const key of ["PG_A", "PG_B", "PG_C", "TAURI_MCP_BRIDGE_PORT"]) {
        delete process.env[key];
      }
    }
    const files = readdirSync(root).filter((name) => name.startsWith("env-")).sort();
    expect(files.map((name) => readFileSync(join(root, name), "utf8"))).toEqual([
      "process run build None",
      `process run app ${bridgePort}`,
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
    expect(error.message).toContain(`listening on: 127.0.0.1:${bridgePort}`);
    expect(startedNames()).toEqual(["app", "child"]);
    expect(startedEntries().filter(({ pid }) => running(pid))).toEqual([]);
    await finish();
  }, 20_000);

  test("builds and start share one time limit", async () => {
    const { prepare } = openEngine(
      {
        build: [python("build", "time.sleep(1)")],
        ...python("app", `time.sleep(1.2)\n${UP}${HOLD}`),
      },
      2_000,
    );
    expect((await failure(prepare())).message).toContain("not ready within 2000ms");
    expect(startedNames()).toEqual(["build", "app"]);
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

  test("an app that had already exited is a warning with its code", async () => {
    const { logs, prepare, finish } = openEngine(
      python(
        "app",
        `${UP}while not os.path.exists("go"): time.sleep(0.02)\nsys.exit(9)`,
      ),
    );
    await prepare();
    writeFileSync(join(root, "go"), "");
    expect(await waitUntil(() => !running(pidOf("app")))).toBe(true);
    await Bun.sleep(50);
    await finish();
    expect(logs.at(-1)).toMatch(/already exited on its own \(exit code 9\)/);
  }, 20_000);
});

describe("ManagedApp", () => {
  function managed(app: TauriAppOptions, extra: Partial<ManagedAppOptions> = {}) {
    const emitter = new EventEmitter();
    const hooks = () =>
      ["SIGINT", "SIGTERM", "exit"].map((event) => emitter.listenerCount(event));
    const instance = new ManagedApp({
      app,
      projectRoot: root,
      runDir: join(root, "run"),
      bridgePort,
      startTimeoutMs: 10_000,
      processRef: emitter,
      ...extra,
    });
    return { instance, emitter, hooks };
  }

  for (const [name, left, message] of [
    ["unproven", "stranger", /could not be proved to belong to this run.*nothing was signalled/],
    ["surviving", "immortal", /still alive after SIGKILL/],
  ] as const) {
    test(`finish rejects a group that is ${name}`, async () => {
      let fake = false;
      const signals: string[] = [];
      const { instance } = managed(python("app", UP + HOLD), {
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
    expect(hooks()).toEqual([0, 0, 0]);
    const starting = instance.start();
    expect(await waitUntil(() => pidOf("build") > 0)).toBe(true);
    expect(hooks()).toEqual([1, 1, 1]);
    writeFileSync(join(root, "go"), "");
    await starting;
    expect(hooks()).toEqual([1, 1, 1]);
    await instance.finish();
    expect(hooks()).toEqual([0, 0, 0]);
  }, 20_000);

  test("a failed start removes the hooks", async () => {
    const { instance, hooks } = managed({
      build: [python("build", "sys.exit(3)")],
      command: "true",
    });
    await expect(instance.start()).rejects.toThrow("exit code 3");
    expect(hooks()).toEqual([0, 0, 0]);
  }, 20_000);

  for (const event of ["SIGINT", "SIGTERM"]) {
    test(`${event} sends SIGTERM to the app and its child`, async () => {
      const { instance, emitter } = managed(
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
      await instance.finish();
      expect(readFileSync(instance.logPath, "utf8")).toContain("CLEAN EXIT");
    }, 20_000);
  }

  test("the exit hook kills an app that ignores SIGTERM", async () => {
    const { instance, emitter } = managed(python("app", IGNORE_TERM + UP + HOLD));
    await instance.start();
    emitter.emit("exit");
    expect(await waitUntil(() => !running(pidOf("app")), 2_000)).toBe(true);
    await instance.finish();
  }, 20_000);
});
