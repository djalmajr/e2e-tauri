import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { createServer, type Server } from "node:net";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SpawnLifecycle,
  type ProcessHookTarget,
} from "../src/lifecycle.ts";

// Fake children: tiny python3 scripts standing in for
// The configured launch command. No app needed.

const READY = `
import signal, sys, time
signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
print("▶ E2E_TAURI_READY pid=1", flush=True)
while True:
    time.sleep(0.05)
`;

const SPLIT_READY = `
import signal, sys, time
signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
print("E2E_TAURI", end="", flush=True)
time.sleep(0.3)
print("_READY pid=1", flush=True)
while True:
    time.sleep(0.05)
`;

const IGNORE_TERM = `
import signal, time
signal.signal(signal.SIGTERM, signal.SIG_IGN)
print("▶ E2E_TAURI_READY pid=1", flush=True)
while True:
    time.sleep(0.05)
`;

const EARLY_EXIT = `
import sys
print("✖ Bridge port 127.0.0.1:9323 is already bound — refusing to reuse an app this script did not start.", flush=True)
sys.exit(3)
`;

const NEVER_READY = `
import time
print("starting but never ready", flush=True)
while True:
    time.sleep(0.05)
`;

const NEVER_READY_IGNORE_TERM = `
import signal, time
signal.signal(signal.SIGTERM, signal.SIG_IGN)
print("starting but never ready", flush=True)
while True:
    time.sleep(0.05)
`;

/** The wait before SIGKILL, and then for the exit: a busy machine needs time to report it. */
const KILL_MS = 1_500;

const dirs: string[] = [];
const livePids: number[] = [];

afterEach(() => {
  for (const pid of livePids.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function fakeChild(
  source: string,
  extra: Partial<ConstructorParameters<typeof SpawnLifecycle>[0]> = {},
): { lifecycle: SpawnLifecycle; logFile: string } {
  const dir = mkdtempSync(join(tmpdir(), "tauri-lifecycle-"));
  dirs.push(dir);
  const script = join(dir, "fake.py");
  writeFileSync(script, source);
  const logFile = join(dir, "logs", "launch.log");
  const lifecycle = new SpawnLifecycle({
    command: "python3",
    args: [script],
    logFile,
    startTimeoutMs: 5_000,
    finishTimeoutMs: 3_000,
    ...extra,
  });
  return { lifecycle, logFile };
}

function trackPid(lifecycle: SpawnLifecycle): number {
  const pid = lifecycle.pid;
  expect(pid).not.toBeNull();
  if (pid !== null) livePids.push(pid);
  return pid as number;
}

const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 3_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return predicate();
}

async function occupyPort(): Promise<{ server: Server; port: number }> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return { server, port: address.port };
}

describe("SpawnLifecycle", () => {
  test("readiness and finish timers do not keep the runner alive", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tauri-lifecycle-timer-"));
    dirs.push(dir);
    const logFile = join(dir, "launch.log");
    const lifecyclePath = join(import.meta.dir, "../src/lifecycle.ts");
    const source = `
      import { SpawnLifecycle } from ${JSON.stringify(lifecyclePath)};
      process.on("unhandledRejection", (reason) => {
        console.error("late rejection:", reason);
      });
      const lifecycle = new SpawnLifecycle({
        command: "python3",
        args: ["-c", ${JSON.stringify(READY)}],
        logFile: ${JSON.stringify(logFile)},
        startTimeoutMs: 15_000,
        finishTimeoutMs: 15_000,
      });
      await lifecycle.start();
      await lifecycle.finish();
      console.log("finished");
    `;
    const started = performance.now();
    const child = Bun.spawn({
      cmd: [process.execPath, "-e", source],
      stdout: "pipe",
      stderr: "pipe",
    });
    const exitCode = await child.exited;
    const elapsed = performance.now() - started;
    const output = await new Response(child.stdout).text();
    const errors = await new Response(child.stderr).text();
    expect(exitCode).toBe(0);
    expect(output).toContain("finished");
    expect(errors).not.toContain("late rejection");
    // Far from both: a slow machine takes over a second to start the processes.
    expect(elapsed).toBeLessThan(10_000);
  }, 30_000);

  test("readiness on the hold line; finish SIGTERMs the script and is idempotent", async () => {
    const { lifecycle, logFile } = fakeChild(READY);
    const { pid } = await lifecycle.start();
    trackPid(lifecycle);
    expect(pidAlive(pid)).toBe(true);
    // The log is a write stream: the marker reaches the file asynchronously,
    // after start() resolved on the piped output.
    expect(
      await waitUntil(() => {
        try {
          return readFileSync(logFile, "utf8").includes("E2E_TAURI_READY");
        } catch {
          return false; // the stream may not have created the file yet
        }
      }),
    ).toBe(true);

    await lifecycle.finish();
    expect(await waitUntil(() => !pidAlive(pid))).toBe(true);
    // Idempotent: a second finish (and finish-before-start shape)
    // resolves without signalling anything.
    await lifecycle.finish();
    await new SpawnLifecycle({
      command: "python3",
      logFile: join(dirs[0] as string, "never.log"),
    }).finish();
  });

  // Mutation captured: matching the marker against each chunk alone.
  test("a readiness marker split across two writes is still seen", async () => {
    const { lifecycle } = fakeChild(SPLIT_READY, { startTimeoutMs: 2_000 });
    const { pid } = await lifecycle.start();
    trackPid(lifecycle);
    expect(pidAlive(pid)).toBe(true);
    await lifecycle.finish();
  });

  test("early exit fails with the exit code, the refusal text (log tail) and the log path", async () => {
    const { lifecycle, logFile } = fakeChild(EARLY_EXIT);
    let caught: unknown = null;
    try {
      await lifecycle.start();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toContain("exit code 3");
    expect(message).toContain("already bound — refusing");
    expect(message).toContain(logFile);
    // finish after a failed start is a no-op, not a second failure.
    await lifecycle.finish();
  });

  test("finish after an early exit does not report a port it never owned", async () => {
    const { server, port } = await occupyPort();
    try {
      const { lifecycle } = fakeChild(EARLY_EXIT, {
        ports: [{ host: "127.0.0.1", port }],
        portFreeTimeoutMs: 300,
      });
      await expect(lifecycle.start()).rejects.toThrow("exit code 3");
      await lifecycle.finish();
    } finally {
      server.close();
    }
  });

  test("finish after readiness still fails when a port stays bound", async () => {
    const { server, port } = await occupyPort();
    try {
      const { lifecycle } = fakeChild(READY, {
        ports: [{ host: "127.0.0.1", port }],
        portFreeTimeoutMs: 300,
      });
      await lifecycle.start();
      trackPid(lifecycle);
      await expect(lifecycle.finish()).rejects.toThrow(String(port));
    } finally {
      server.close();
    }
  });

  test("start timeout fails with the log tail and leaves nothing running", async () => {
    const { lifecycle, logFile } = fakeChild(NEVER_READY, {
      // A slow machine takes long to open the child, which has to write first.
      startTimeoutMs: 3_000,
      finishTimeoutMs: 2_000,
    });
    let caught: unknown = null;
    try {
      await lifecycle.start();
    } catch (err) {
      caught = err;
    }
    const pid = lifecycle.pid;
    if (pid !== null) livePids.push(pid);
    expect((caught as Error).message).toContain('readiness marker "E2E_TAURI_READY" not seen within 3000ms');
    expect((caught as Error).message).toContain("starting but never ready");
    expect((caught as Error).message).toContain(logFile);
    expect(pid).not.toBeNull();
    expect(await waitUntil(() => !pidAlive(pid as number))).toBe(true);
  });

  test("start timeout escalates to SIGKILL for a child ignoring SIGTERM", async () => {
    const { lifecycle } = fakeChild(NEVER_READY_IGNORE_TERM, {
      startTimeoutMs: 3_000,
      finishTimeoutMs: KILL_MS,
    });
    let caught: unknown = null;
    try {
      await lifecycle.start();
    } catch (err) {
      caught = err;
    }
    const pid = lifecycle.pid;
    if (pid !== null) livePids.push(pid);
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain("not seen within 3000ms");
    // By then it ignores the signal.
    expect((caught as Error).message).toContain("starting but never ready");
    expect(pid).not.toBeNull();
    expect(await waitUntil(() => !pidAlive(pid as number))).toBe(true);
  });

  test("a child ignoring SIGTERM is killed after the finish bound", async () => {
    const { lifecycle } = fakeChild(IGNORE_TERM, { finishTimeoutMs: KILL_MS });
    await lifecycle.start();
    const pid = trackPid(lifecycle);
    await lifecycle.finish();
    expect(await waitUntil(() => !pidAlive(pid))).toBe(true);
    expect(lifecycle.exited).toBe(true);
  });

  test("SIGINT/SIGTERM handler forwards SIGTERM to the child (interrupt hook)", async () => {
    // Mutation guard: skipping hook registration makes this test fail
    // — the fake child stays alive after the interrupt.
    const emitter = new EventEmitter();
    const processRef: ProcessHookTarget = {
      on: (event, listener) => emitter.on(event, listener),
      off: (event, listener) => emitter.off(event, listener),
    };
    const { lifecycle } = fakeChild(READY, { processRef });
    await lifecycle.start();
    const pid = trackPid(lifecycle);
    expect(emitter.listenerCount("SIGINT")).toBe(1);
    expect(emitter.listenerCount("exit")).toBe(1);

    emitter.emit("SIGINT");
    expect(await waitUntil(() => !pidAlive(pid))).toBe(true);

    // Child already gone: finish resolves and removes the hooks.
    await lifecycle.finish();
    expect(emitter.listenerCount("SIGINT")).toBe(0);
    expect(emitter.listenerCount("SIGTERM")).toBe(0);
    expect(emitter.listenerCount("exit")).toBe(0);
  });
});

/** Waits for a pid file written by a fixture and tracks the PID for cleanup. */
async function trackedPidFrom(file: string): Promise<number> {
  const read = () => {
    try {
      return Number(readFileSync(file, "utf8"));
    } catch {
      return 0;
    }
  };
  expect(await waitUntil(() => read() > 0)).toBe(true);
  const pid = read();
  livePids.push(pid);
  return pid;
}

function pidFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "tauri-lifecycle-pid-"));
  dirs.push(dir);
  return join(dir, "pid");
}

/** The "app": inherits the output, optionally listens, ignores its parent. */
const app = (file: string, listenHost?: string) => `
import os, socket, sys, time
${
  listenHost === undefined
    ? ""
    : `s = socket.socket(${listenHost.includes(":") ? "socket.AF_INET6" : "socket.AF_INET"})
s.bind((${JSON.stringify(listenHost)}, int(sys.argv[1])))
s.listen()`
}
with open(${JSON.stringify(`${file}.tmp`)}, "w") as f:
    f.write(str(os.getpid()))
os.rename(${JSON.stringify(`${file}.tmp`)}, ${JSON.stringify(file)})
print("E2E_TAURI_READY", flush=True)
time.sleep(60)
`;

/** A shell with no trap in front of the app: it dies, the app stays. */
function shellWithApp(
  file: string,
  port: number,
  listenHost?: string,
  extra: Partial<ConstructorParameters<typeof SpawnLifecycle>[0]> = {},
) {
  return fakeChild("", {
    command: "/bin/sh",
    args: ["-c", 'python3 -c "$0" "$1" & wait', app(file, listenHost), String(port)],
    ...extra,
  });
}

async function freePort(): Promise<number> {
  const { server, port } = await occupyPort();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function fakeProcess(): { emitter: EventEmitter; processRef: ProcessHookTarget } {
  const emitter = new EventEmitter();
  return {
    emitter,
    processRef: {
      on: (event, listener) => emitter.on(event, listener),
      off: (event, listener) => emitter.off(event, listener),
    },
  };
}

const messageOf = (promise: Promise<unknown>): Promise<string> =>
  promise.then(
    () => "RESOLVED",
    (err: unknown) => (err as Error).message,
  );

describe("the command dies and the app stays", () => {
  // Mutation captured: resolving without the port check once the child exited.
  for (const death of ["interrupt", "crash", "finish"] as const) {
    test(`finish names the port and the log after the command's death by ${death}`, async () => {
      const file = pidFile();
      const port = await freePort();
      const { emitter, processRef } = fakeProcess();
      const warnings: string[] = [];
      const { lifecycle, logFile } = shellWithApp(file, port, "127.0.0.1", {
        ports: [{ host: "127.0.0.1", port }],
        portFreeTimeoutMs: 300,
        processRef,
        onWarning: (message) => warnings.push(message),
      });
      const { pid } = await lifecycle.start();
      livePids.push(pid);
      const appPid = await trackedPidFrom(file);
      if (death === "interrupt") emitter.emit("SIGTERM");
      if (death === "crash") process.kill(pid, "SIGKILL");
      if (death !== "finish") {
        expect(await waitUntil(() => lifecycle.exited)).toBe(true);
      }
      const message = await messageOf(lifecycle.finish());
      expect(message).toContain(`127.0.0.1:${port}`);
      expect(message).toContain(`pid ${pid}`);
      expect(message).toContain("may still be running");
      expect(message).toContain(logFile);
      expect(warnings).toEqual([]);
      expect(pidAlive(appPid)).toBe(true);
      // Mutation captured: a second attempt instead of the first outcome.
      process.kill(appPid, "SIGKILL");
      expect(await waitUntil(() => !pidAlive(appPid))).toBe(true);
      expect(await messageOf(lifecycle.finish())).toBe(message);
    }, 10_000);
  }

  // Mutation captured: waiting for `close`, or dropping the warning.
  test("a descendant holding only the output is a warning, not a failure", async () => {
    const file = pidFile();
    const warnings: string[] = [];
    const { lifecycle, logFile } = shellWithApp(file, 0, undefined, {
      onWarning: (message) => warnings.push(message),
    });
    const { pid } = await lifecycle.start();
    livePids.push(pid);
    await trackedPidFrom(file);
    const started = performance.now();
    await lifecycle.finish();
    expect(performance.now() - started).toBeLessThan(2_000);
    await lifecycle.finish();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("still holds its output");
    expect(readFileSync(logFile, "utf8")).toContain(warnings[0] as string);
  });

  test("a clean finish gives no warning", async () => {
    const warnings: string[] = [];
    const { lifecycle } = fakeChild(READY, {
      onWarning: (message) => warnings.push(message),
    });
    await lifecycle.start();
    trackPid(lifecycle);
    await lifecycle.finish();
    expect(warnings).toEqual([]);
  });

  // Mutation captured: waiting for `close` before readiness.
  test("an exit before readiness fails promptly while a descendant holds the output", async () => {
    const file = pidFile();
    const { lifecycle } = fakeChild("", {
      command: "/bin/sh",
      args: [
        "-c",
        'python3 -c "$0" & while [ ! -f "$1" ]; do sleep 0.05; done; exit 4',
        app(file).replace("E2E_TAURI_READY", "not the marker"),
        file,
      ],
      startTimeoutMs: 8_000,
    });
    const started = performance.now();
    const message = await messageOf(lifecycle.start());
    expect(performance.now() - started).toBeLessThan(4_000);
    await trackedPidFrom(file);
    expect(message).toContain("exit code 4");
    expect(message).toContain("still holds its output");
    await lifecycle.finish();
  }, 10_000);
});

describe("port check after the exit", () => {
  // Mutation captured: counting every connect error as a free port.
  test("a port that cannot be proved free fails finish", async () => {
    const port = { host: "no-such-host.invalid", port: 1 };
    const { lifecycle } = fakeChild(READY, { ports: [port], portFreeTimeoutMs: 100 });
    await lifecycle.start();
    trackPid(lifecycle);
    await expect(lifecycle.finish()).rejects.toThrow("no-such-host.invalid:1");
  });
});

describe("finish budget", () => {
  // Mutation captured: ignoring timeoutMs.
  test("a child ignoring SIGTERM is dead within a 3000ms budget", async () => {
    const { lifecycle } = fakeChild(IGNORE_TERM, { finishTimeoutMs: 30_000 });
    await lifecycle.start();
    const pid = trackPid(lifecycle);
    const started = performance.now();
    await Promise.race([
      lifecycle.finish({ timeoutMs: 3_000 }),
      new Promise((resolve) => setTimeout(resolve, 3_000)),
    ]);
    expect(performance.now() - started).toBeLessThan(3_000);
    expect(pidAlive(pid)).toBe(false);
  });

  // Mutation captured: a share without its minimum (SIGKILL would come at once).
  test("a budget below the margin still gives SIGTERM time to work", async () => {
    const { lifecycle } = fakeChild(IGNORE_TERM);
    await lifecycle.start();
    trackPid(lifecycle);
    // The gap between the signals, not the child's reaction: how fast a child
    // exits, or is seen to exit, depends on the machine.
    const sent: { signal: unknown; at: number }[] = [];
    const original = ChildProcess.prototype.kill;
    const kill = spyOn(ChildProcess.prototype, "kill").mockImplementation(
      function (this: ChildProcess, signal) {
        sent.push({ signal, at: performance.now() });
        return original.call(this, signal);
      },
    );
    try {
      await lifecycle.finish({ timeoutMs: 10 }).catch(() => {});
    } finally {
      kill.mockRestore();
    }
    expect(sent.map(({ signal }) => signal)).toEqual(["SIGTERM", "SIGKILL"]);
    expect(sent[1]!.at - sent[0]!.at).toBeGreaterThanOrEqual(95);
  });

  // Mutation captured: a share that exceeds the configured limit.
  test("a large budget does not extend the configured limits", async () => {
    const { lifecycle } = fakeChild(IGNORE_TERM, { finishTimeoutMs: KILL_MS });
    await lifecycle.start();
    trackPid(lifecycle);
    const started = performance.now();
    await lifecycle.finish({ timeoutMs: 60_000 });
    expect(performance.now() - started).toBeLessThan(4_000);
  });
});

describe("interrupt hooks", () => {
  // Mutation captured: removing the hooks before the exit is proven.
  test("stay until the child's exit is proven", async () => {
    const { emitter, processRef } = fakeProcess();
    const { lifecycle } = fakeChild(IGNORE_TERM, {
      processRef,
      finishTimeoutMs: KILL_MS,
    });
    await lifecycle.start();
    const pid = trackPid(lifecycle);
    const finishing = lifecycle.finish();
    expect(emitter.listenerCount("exit")).toBe(1);
    await finishing;
    expect(pidAlive(pid)).toBe(false);
    expect(emitter.listenerCount("exit")).toBe(0);
  });

  // Mutation captured: SIGKILL from the exit hook, which would stop a script
  // halfway through the teardown of its app.
  test("the exit hook never kills, even after a SIGTERM", async () => {
    const { emitter, processRef } = fakeProcess();
    const { lifecycle } = fakeChild(IGNORE_TERM, {
      processRef,
      finishTimeoutMs: KILL_MS,
    });
    await lifecycle.start();
    const pid = trackPid(lifecycle);
    emitter.emit("SIGTERM");
    emitter.emit("exit");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(pidAlive(pid)).toBe(true);
    await lifecycle.finish();
  });

  // Mutation captured: signalling after the child's exit.
  test("nothing is signalled after the exit", async () => {
    const { emitter, processRef } = fakeProcess();
    const { lifecycle } = fakeChild(READY, { processRef });
    const { pid } = await lifecycle.start();
    livePids.push(pid);
    process.kill(pid, "SIGKILL");
    expect(await waitUntil(() => lifecycle.exited)).toBe(true);
    const kill = spyOn(ChildProcess.prototype, "kill");
    try {
      emitter.emit("SIGINT");
      emitter.emit("exit");
      await lifecycle.finish();
      expect(kill).not.toHaveBeenCalled();
    } finally {
      kill.mockRestore();
    }
  });
});

describe("a command that cannot start", () => {
  // Mutation captured: removing the `error` listener.
  for (const [name, extra, cause] of [
    ["missing command", { command: "no-such-command-e2e-tauri" }, /ENOENT|not found/],
    ["missing cwd", { cwd: "/no/such/dir-e2e-tauri" }, /ENOENT/],
    ["cwd that is a file", { cwd: import.meta.path }, /ENOTDIR/],
  ] as const) {
    test(`${name}: names the system error, the command and the log`, async () => {
      const { emitter, processRef } = fakeProcess();
      const { lifecycle, logFile } = fakeChild(READY, { ...extra, processRef });
      const message = await messageOf(lifecycle.start());
      expect(message).toMatch(cause);
      expect(message).toContain("command" in extra ? extra.command : "python3");
      expect(message).toContain(logFile);
      expect(lifecycle.pid).toBeNull();
      expect(emitter.listenerCount("exit")).toBe(0);
      await lifecycle.finish();
    });
  }
});

// The runner is a Node process, and Bun reports some spawn errors differently.
describe.skipIf(Bun.which("node") === null)("a command that cannot start, under Node", () => {
  // Mutation captured: removing the `error` listener (Node then crashes).
  for (const [name, extra] of [
    ["missing command", { command: "no-such-command-e2e-tauri" }],
    ["missing cwd", { command: "python3", cwd: "/no/such/dir-e2e-tauri" }],
  ] as const) {
    test(`${name} is a rejection, not an uncaught exception`, async () => {
      const logFile = pidFile();
      const child = Bun.spawn({
        cmd: [
          "node",
          "--input-type=module",
          "-e",
          `import { SpawnLifecycle } from ${JSON.stringify(join(import.meta.dir, "../src/lifecycle.ts"))};
           const lifecycle = new SpawnLifecycle(${JSON.stringify({ ...extra, logFile })});
           await lifecycle.start().catch((err) => console.log("REJECTED", err.message));
           await lifecycle.finish();`,
        ],
        stdout: "pipe",
        stderr: "pipe",
      });
      const output = await new Response(child.stdout).text();
      expect(await child.exited).toBe(0);
      expect(output).toContain("REJECTED");
      expect(output).toContain("ENOENT");
      expect(output).toContain(extra.command);
      expect(output).toContain(logFile);
    });
  }
});

describe("readiness marker in awkward output", () => {
  const HOLD = "\nwhile True:\n    time.sleep(0.05)\n";
  const cases = {
    // Mutation captured: truncating before searching.
    "marker followed by 9000 bytes in the same chunk": {
      source: `import sys, time
sys.stdout.buffer.write(b"E2E_TAURI_READY\\n" + b"x" * 9000)
sys.stdout.flush()${HOLD}`,
    },
    // Mutation captured: decoding each chunk alone.
    "multibyte marker split inside a character": {
      readyMarker: "PRONTO ✔",
      source: `import sys, time
data = "PRONTO ✔".encode()
sys.stdout.buffer.write(data[:-1]); sys.stdout.flush()
time.sleep(0.3)
sys.stdout.buffer.write(data[-1:]); sys.stdout.flush()${HOLD}`,
    },
    // Mutation captured: one search buffer for both streams.
    "marker split on stderr with stdout in between": {
      source: `import sys, time
sys.stderr.write("E2E_TAURI"); sys.stderr.flush()
time.sleep(0.3)
sys.stdout.write("noise"); sys.stdout.flush()
time.sleep(0.3)
sys.stderr.write("_READY"); sys.stderr.flush()${HOLD}`,
    },
  };
  for (const [name, { source, ...extra }] of Object.entries(cases)) {
    test(name, async () => {
      const { lifecycle } = fakeChild(source, { startTimeoutMs: 3_000, ...extra });
      await lifecycle.start();
      trackPid(lifecycle);
      await lifecycle.finish();
    });
  }

  test("a marker split between the two streams is not readiness", async () => {
    const { lifecycle } = fakeChild(
      `import sys, time
sys.stdout.write("E2E_TAURI"); sys.stdout.flush()
time.sleep(0.2)
sys.stderr.write("_READY"); sys.stderr.flush()${HOLD}`,
      { startTimeoutMs: 3_000 },
    );
    expect(await messageOf(lifecycle.start())).toContain("not seen within 3000ms");
  });
});
