import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { createServer, type Server } from "node:net";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseProcStartTime,
  readProcessStartTime,
  SpawnLifecycle,
  type ProcessHookTarget,
} from "../src/lifecycle.ts";

// Fake children: tiny python3 scripts standing in for
// The configured launch command. No app needed.

const READY = `
import signal, sys, time
print("▶ E2E_TAURI_READY pid=1", flush=True)
signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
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
print("▶ E2E_TAURI_READY pid=1", flush=True)
signal.signal(signal.SIGTERM, signal.SIG_IGN)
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

describe("parseProcStartTime", () => {
  test("reads field 22 after the last ')' (comm with spaces/parens)", () => {
    // pid (comm) state ppid ... starttime is field 22 overall.
    const fields = Array.from({ length: 20 }, (_, i) => `f${i + 3}`);
    fields[19] = "START42";
    const stat = `123 (weird (comm) name) ${fields.join(" ")}`;
    expect(parseProcStartTime(stat)).toBe("START42");
    expect(parseProcStartTime("garbage")).toBeNull();
  });
});

async function occupyPort(): Promise<{ server: Server; port: number }> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return { server, port: address.port };
}

describe("SpawnLifecycle", () => {
  test("finish does not signal a child when its start time is unknown", async () => {
    const { lifecycle } = fakeChild(READY, { readStartTime: () => null });
    await lifecycle.start();
    const pid = trackPid(lifecycle);
    await lifecycle.finish();
    expect(pidAlive(pid)).toBe(true);
  });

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
        startTimeoutMs: 1500,
        finishTimeoutMs: 1500,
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
    expect(elapsed).toBeLessThan(1_200);
  });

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
      startTimeoutMs: 400,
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
    expect((caught as Error).message).toContain("not seen within 400ms");
    expect((caught as Error).message).toContain("starting but never ready");
    expect((caught as Error).message).toContain(logFile);
    expect(pid).not.toBeNull();
    expect(await waitUntil(() => !pidAlive(pid as number))).toBe(true);
  });

  test("start timeout escalates to SIGKILL for a child ignoring SIGTERM", async () => {
    const { lifecycle } = fakeChild(NEVER_READY_IGNORE_TERM, {
      startTimeoutMs: 200,
      finishTimeoutMs: 200,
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
    expect((caught as Error).message).toContain("not seen within 200ms");
    expect(pid).not.toBeNull();
    expect(await waitUntil(() => !pidAlive(pid as number))).toBe(true);
  });

  test("a child ignoring SIGTERM is killed after the finish bound", async () => {
    const { lifecycle } = fakeChild(IGNORE_TERM, { finishTimeoutMs: 500 });
    await lifecycle.start();
    const pid = trackPid(lifecycle);
    await lifecycle.finish();
    expect(await waitUntil(() => !pidAlive(pid))).toBe(true);
    expect(lifecycle.exited).toBe(true);
  });

  test("finish refuses to signal a PID whose start time changed (PID-reuse guard)", async () => {
    // Mutation guard: dropping the start-time check in finish makes
    // this test fail — the fake child would receive SIGTERM and die.
    let calls = 0;
    const { lifecycle } = fakeChild(READY, {
      readStartTime: (pid) => {
        calls += 1;
        if (calls === 1) {
          // Real capture at spawn.
          return readProcessStartTime(pid);
        }
        return "999999999999"; // a stranger now owns the PID
      },
    });
    await lifecycle.start();
    const pid = trackPid(lifecycle);
    await lifecycle.finish();
    expect(pidAlive(pid)).toBe(true);
    // Hooks are gone after finish even on the guard path.
    await lifecycle.finish();
    expect(pidAlive(pid)).toBe(true);
  });

  test("interrupt guard failure is reported by finish", async () => {
    const emitter = new EventEmitter();
    const processRef: ProcessHookTarget = {
      on: (event, listener) => emitter.on(event, listener),
      off: (event, listener) => emitter.off(event, listener),
    };
    let calls = 0;
    const { lifecycle } = fakeChild(READY, {
      processRef,
      readStartTime: (pid) => {
        calls += 1;
        return calls === 1 ? readProcessStartTime(pid) : "999999999999";
      },
    });
    await lifecycle.start();
    const pid = trackPid(lifecycle);
    emitter.emit("SIGINT");
    await expect(lifecycle.finish()).rejects.toThrow("guard failed after interrupt");
    expect(pidAlive(pid)).toBe(true);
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

