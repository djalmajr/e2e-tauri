import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SpawnLifecycle } from "../src/lifecycle.ts";
import { ProcessGroup } from "../src/process-group.ts";
import { sleep } from "../src/teardown.ts";

/** What only Windows does. The other files about processes need Unix. */

/** Starts a process of its own, says its PID, and stays. */
const PARENT = `
  const { spawn } = require("node:child_process");
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  console.log("child " + child.pid + " ready");
  setInterval(() => {}, 1000);
`;
const ARGS = ["-e", PARENT];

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

afterEach(() => {
  for (const pid of pids.splice(0)) if (isAlive(pid)) process.kill(pid);
});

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

  test("so does the hook that runs when the runner exits", async () => {
    const { group, child } = await openParent();
    expect(group.signalNow("SIGKILL")).toBe(true);
    expect(await waitFor(() => !isAlive(group.pid) && !isAlive(child))).toBe(true);
  }, 30_000);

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
    const dir = mkdtempSync(join(tmpdir(), "tauri-windows-"));
    try {
      const lifecycle = new SpawnLifecycle({
        command: process.execPath,
        args: ARGS,
        logFile: join(dir, "run.log"),
        readyMarker: "ready",
        startTimeoutMs: 10_000,
        finishTimeoutMs: 5_000,
      });
      const { pid, logPath } = await lifecycle.start();
      pids.push(pid);
      await waitFor(() => /child \d+/.test(readFileSync(logPath, "utf8")));
      const child = Number(/child (\d+)/.exec(readFileSync(logPath, "utf8"))![1]);
      pids.push(child);
      await lifecycle.finish();
      expect(await waitFor(() => !isAlive(pid) && !isAlive(child))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
