import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { SpawnLifecycle } from "../src/lifecycle.ts";
import { ManagedApp, type ManagedAppOptions } from "../src/managed-app.ts";
import { ProcessGroup } from "../src/process-group.ts";
import { holdPort, isPortFree, sleep } from "../src/teardown.ts";

/** What only Windows does. The other files about processes need Unix. */

/**
 * Starts a process of its own, says its PID, and stays. Without `detached`,
 * Windows would end that process with this one, whatever the engine does.
 */
const PARENT = `
  const { spawn } = require("node:child_process");
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
  console.log("child " + child.pid + " ready");
  setInterval(() => {}, 1000);
`;
const ARGS = ["-e", PARENT];
const port = 9431;

test("a port is held by one run at a time, on each system", async () => {
  const held = await holdPort(port);
  if (held === null) return; // No IPv6 here.
  expect(await holdPort(port).then(() => "held twice", (err: NodeJS.ErrnoException) => err.code)).toBe("EADDRINUSE");
  // Refused at first, and asked for again: on Linux, two at once can both be refused.
  const waiting = holdPort(port);
  await new Promise((resolve) => held.close(resolve));
  const again = await waiting;
  await new Promise((resolve) => again!.close(resolve));
});

/** The same, answering on the port as the bridge of an app does. */
const APP = `
  require("node:net").createServer().listen(${port}, "127.0.0.1", () =>
    console.log("[MCP][WS_SERVER][INFO] WebSocket server listening on: 127.0.0.1:${port}"));
  ${PARENT}
`;

const env = Object.fromEntries(
  Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
);

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(done: () => boolean, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!done() && Date.now() < deadline) await sleep(50);
  return done();
}

const pids: number[] = [];
const dirs: string[] = [];

afterEach(() => {
  for (const pid of pids.splice(0)) if (isAlive(pid)) process.kill(pid);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tauri-windows-"));
  dirs.push(dir);
  return dir;
}

/** In place of the runner: a signal can be sent to it alone. */
const fakeRunner = () =>
  Object.assign(new EventEmitter(), {
    pid: 1,
    sent: [] as string[],
    kill(_pid: number, signal: string) {
      this.sent.push(signal);
    },
  });

function manage(app: Pick<ManagedAppOptions["app"], "build">, processRef?: ManagedAppOptions["processRef"]): ManagedApp {
  const projectRoot = tempDir();
  return new ManagedApp({
    app: { command: process.execPath, args: ["-e", APP], ...app },
    ...(processRef ? { processRef } : {}),
    projectRoot,
    runDir: join(projectRoot, "run"),
    bridgePort: port,
    startTimeoutMs: 15_000,
    finishTimeoutMs: 5_000,
  });
}

/** The PID that a process running PARENT wrote to the log. Both must be alive. */
async function childOf(pid: number | undefined, logPath: string): Promise<number> {
  const found = () => (existsSync(logPath) ? /child (\d+)/.exec(readFileSync(logPath, "utf8")) : null);
  await waitFor(() => found() !== null);
  const child = Number(found()?.[1]);
  const both = pid === undefined ? [child] : [pid, child];
  pids.push(...both);
  expect(both.map(isAlive)).toEqual(both.map(() => true));
  return child;
}

async function openParent(): Promise<{ group: ProcessGroup; child: number }> {
  let output = "";
  const group = await ProcessGroup.spawn({
    command: process.execPath,
    args: ARGS,
    env,
    onOutput: (text) => (output += text),
  });
  pids.push(group.pid);
  expect(await waitFor(() => /child \d+ ready/.test(output))).toBe(true);
  const child = Number(/child (\d+)/.exec(output)![1]);
  pids.push(child);
  expect([group.pid, child].map(isAlive)).toEqual([true, true]);
  return { group, child };
}

describe.skipIf(process.platform !== "win32")("on Windows", () => {
  test("ending a command ends what it started", async () => {
    const { group, child } = await openParent();
    expect(await group.terminate({ termTimeoutMs: 5_000, killTimeoutMs: 5_000 })).toBe("gone");
    expect([group.pid, child].map(isAlive)).toEqual([false, false]);
  }, 30_000);

  test("signalNow, for the hooks, ends what the command started too", async () => {
    const { group, child } = await openParent();
    expect(group.signalNow("SIGKILL")).toBe(true);
    expect(await waitFor(() => !isAlive(group.pid) && !isAlive(child))).toBe(true);
  }, 30_000);

  test("a runner that exits in the middle ends the app and what it started", async () => {
    const dir = tempDir();
    const module = pathToFileURL(join(import.meta.dir, "../src/managed-app.ts")).href;
    const runner = `
      const { ManagedApp } = await import(${JSON.stringify(module)});
      const managed = new ManagedApp({
        app: { command: process.execPath, args: ["-e", ${JSON.stringify(APP)}] },
        projectRoot: ${JSON.stringify(dir)},
        runDir: ${JSON.stringify(join(dir, "run"))},
        bridgePort: ${port},
      });
      const { pid } = await managed.start();
      while (!/child \\d+/.test(require("node:fs").readFileSync(managed.logPath, "utf8"))) await Bun.sleep(50);
      console.log(pid);
      process.exit(7);
    `;
    const child = Bun.spawn({ cmd: [process.execPath, "-e", runner], stdout: "pipe", stderr: "inherit" });
    expect(await child.exited).toBe(7);
    const app = Number(await new Response(child.stdout).text());
    const started = Number(/child (\d+)/.exec(readFileSync(join(dir, "run/run.log"), "utf8"))![1]);
    pids.push(app, started);
    expect(await waitFor(() => !isAlive(app) && !isAlive(started))).toBe(true);
  }, 30_000);

  // Ctrl-C, and a terminal that closes. Only after the second does the engine
  // end the runner itself, with the one signal that does it there.
  for (const [event, sent] of [["SIGINT", []], ["SIGHUP", ["SIGTERM"]]] as const) {
    test(`${event} ends the app with what it started`, async () => {
      const processRef = fakeRunner();
      const managed = manage({}, processRef);
      const { pid, logPath } = await managed.start();
      const child = await childOf(pid, logPath);
      processRef.emit(event);
      expect(await waitFor(() => !isAlive(pid) && !isAlive(child))).toBe(true);
      expect(processRef.sent).toEqual([...sent]);
      await managed.finish().catch(() => {});
    }, 30_000);

    test(`${event} ends a launch command with what it started`, async () => {
      const processRef = fakeRunner();
      const lifecycle = new SpawnLifecycle({
        command: process.execPath,
        args: ARGS,
        logFile: join(tempDir(), "run.log"),
        readyMarker: "ready",
        processRef,
      });
      const { pid, logPath } = await lifecycle.start();
      const child = await childOf(pid, logPath);
      processRef.emit(event);
      expect(await waitFor(() => !isAlive(pid) && !isAlive(child))).toBe(true);
      expect(processRef.sent).toEqual([...sent]);
      await lifecycle.finish().catch(() => {});
    }, 30_000);
  }

  test("a command that cannot be ended has survived", async () => {
    const group = await ProcessGroup.spawn({ command: process.execPath, args: ARGS, env, kill: () => {} });
    pids.push(group.pid);
    expect(await group.terminate({ termTimeoutMs: 200, killTimeoutMs: 200 })).toBe("survived");
  }, 30_000);

  test("the window of the app can be seen", async () => {
    const group = await ProcessGroup.spawn({ command: "charmap", env });
    pids.push(group.pid);
    // Zero for a process without a visible window.
    const handle = () =>
      Number(execFileSync("powershell", ["-NoProfile", "-Command", `(Get-Process -Id ${group.pid}).MainWindowHandle`], { encoding: "utf8" }));
    let seen = 0;
    for (let tries = 0; tries < 10 && seen === 0; tries++) seen = handle();
    expect(seen).not.toBe(0);
    expect(await group.terminate({ termTimeoutMs: 5_000, killTimeoutMs: 5_000 })).toBe("gone");
  }, 60_000);

  test("a command that exits on its own is gone, and nothing is ended", async () => {
    const group = await ProcessGroup.spawn({
      command: process.execPath,
      args: ["-e", "process.exit(3)"],
      env,
    });
    expect(await group.exit).toEqual({ code: 3, signal: null });
    expect(group.signalNow("SIGKILL")).toBe(false);
    expect(await group.terminate({ termTimeoutMs: 1_000, killTimeoutMs: 1_000 })).toBe("gone");
  }, 30_000);

  test("a launch command is ended with what it started", async () => {
    const lifecycle = new SpawnLifecycle({
      command: process.execPath,
      args: ARGS,
      logFile: join(tempDir(), "run.log"),
      readyMarker: "ready",
      startTimeoutMs: 10_000,
      finishTimeoutMs: 5_000,
    });
    const { pid, logPath } = await lifecycle.start();
    const child = await childOf(pid, logPath);
    await lifecycle.finish();
    expect(await waitFor(() => !isAlive(pid) && !isAlive(child))).toBe(true);
  }, 30_000);

  test("the app opens after its build, and finish ends it with what it started", async () => {
    const managed = manage({ build: [{ command: process.execPath, args: ["-e", "console.log('built')"] }] });
    const { pid, logPath } = await managed.start();
    const child = await childOf(pid, logPath);
    expect(readFileSync(logPath, "utf8")).toStartWith("built");
    expect(await isPortFree("127.0.0.1", port)).toBe(false);
    await managed.finish();
    expect([pid, child].map(isAlive)).toEqual([false, false]);
    expect(await isPortFree("127.0.0.1", port)).toBe(true);
  }, 30_000);

  test("a script such as npm runs through cmd", async () => {
    const managed = manage({ build: [{ command: "cmd", args: ["/c", "npm", "--version"] }] });
    const { pid, logPath } = await managed.start();
    await childOf(pid, logPath);
    expect(readFileSync(logPath, "utf8")).toMatch(/^\d+\.\d+\.\d+/);
    await managed.finish();
  }, 30_000);

  test("a start cancelled during the build ends the build with what it started", async () => {
    const managed = manage({ build: [{ command: process.execPath, args: ARGS }] });
    const cancel = new AbortController();
    const started = managed.start(cancel.signal).catch((error: Error) => error.message);
    const child = await childOf(undefined, managed.logPath);
    cancel.abort();
    expect(await started).toContain("cancelled while running build[0]");
    expect(await waitFor(() => !isAlive(child))).toBe(true);
  }, 30_000);
});
