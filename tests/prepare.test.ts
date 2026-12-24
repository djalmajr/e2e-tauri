import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:net";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EngineError } from "e2e/engine";
import { tauri, type TauriLaunchOptions } from "../src/index.ts";

/** Spawn mode through the engine, with a tiny child instead of an app. */

const CHILD = `
import signal, sys, time
signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
print("MY_APP_UP", flush=True)
while True:
    time.sleep(0.05)
`;

let root = "";
let server: Server | null = null;

afterEach(() => {
  server?.close();
  server = null;
  if (root !== "") rmSync(root, { recursive: true, force: true });
  root = "";
});

async function listen(): Promise<number> {
  const created = createServer();
  server = created;
  await new Promise<void>((resolve) => created.listen(0, "127.0.0.1", resolve));
  return (created.address() as { port: number }).port;
}

async function freePort(): Promise<number> {
  const port = await listen();
  await new Promise((resolve) => server?.close(resolve));
  server = null;
  return port;
}

describe("spawn mode launch options", () => {
  // Mutation captured: ignoring launch.readyMarker (start times out) or
  // leaving launch.ports out of the check after exit (finish resolves).
  test("waits for the custom marker and reports an extra port left bound", async () => {
    root = mkdtempSync(join(tmpdir(), "e2e-tauri-prepare-"));
    const bridgePort = await freePort();
    const extra = await listen();
    const engine = tauri({
      bridgePort,
      expectedTitle: "Sample App (e2e)",
      ready: "true",
      startTimeoutMs: 4_000,
      launch: {
        command: "python3",
        args: ["-c", CHILD],
        readyMarker: "MY_APP_UP",
        ports: [extra],
      },
    });
    const logs: string[] = [];
    await engine.prepare!({
      projectRoot: root,
      slots: 1,
      env: {},
      log: (line: string) => logs.push(line),
    } as never);
    expect(logs.join("\n")).toContain("isolated instance up");
    await expect(engine.finish!({} as never)).rejects.toThrow(`127.0.0.1:${extra}`);
  }, 15_000);
});

async function listensOnIpv6(): Promise<boolean> {
  const probe = createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      probe.once("error", reject);
      probe.listen(0, "::1", resolve);
    });
    return true;
  } catch {
    return false;
  } finally {
    probe.close();
  }
}
const hasIpv6 = await listensOnIpv6();

const prepareInfo = (signal = new AbortController().signal) =>
  ({ projectRoot: root, slots: 1, env: {}, signal, log: () => {} }) as never;

const finishInfo = (timeoutMs: number) => ({ timeoutMs, log: () => {} }) as never;

async function spawnEngine(launch: TauriLaunchOptions) {
  root = mkdtempSync(join(tmpdir(), "e2e-tauri-prepare-"));
  return tauri({
    bridgePort: await freePort(),
    expectedTitle: "Sample App (e2e)",
    ready: "true",
    startTimeoutMs: 8_000,
    launch: { readyMarker: "MY_APP_UP", ...launch },
  });
}

const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Prints its PID through a file, then runs `body`. */
const withPid = (body: string) => `
import os, signal, sys, time
with open(sys.argv[1] + ".tmp", "w") as f:
    f.write(str(os.getpid()))
os.rename(sys.argv[1] + ".tmp", sys.argv[1])
${body}
while True:
    time.sleep(0.05)
`;

async function readPid(file: string): Promise<number> {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      return Number(readFileSync(file, "utf8"));
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  throw new Error(`no pid in ${file}`);
}

describe("spawn mode failures and bounds", () => {
  // Mutation captured: checking 127.0.0.1 alone.
  test.skipIf(!hasIpv6)("a server left on ::1 alone fails finish", async () => {
    const created = createServer();
    server = created;
    await new Promise<void>((resolve) => created.listen(0, "::1", resolve));
    const { port } = created.address() as { port: number };
    const engine = await spawnEngine({
      command: "python3",
      args: ["-c", CHILD],
      ports: [port],
    });
    await engine.prepare!(prepareInfo());
    await expect(engine.finish!(finishInfo(4_000))).rejects.toThrow(`::1:${port}`);
  }, 15_000);

  test("a free extra port passes finish", async () => {
    const engine = await spawnEngine({
      command: "python3",
      args: ["-c", CHILD],
      ports: [await freePort()],
    });
    await engine.prepare!(prepareInfo());
    await engine.finish!(finishInfo(4_000));
  }, 15_000);

  // Mutation captured: a relative cwd taken from the runner's directory.
  test("a relative launch.cwd is resolved against the project root", async () => {
    const engine = await spawnEngine({
      command: "python3",
      args: [
        "-c",
        `import os\nopen("where", "w").write(os.getcwd())\n${CHILD}`,
      ],
      cwd: "nested/dir",
    });
    mkdirSync(join(root, "nested/dir"), { recursive: true });
    await engine.prepare!(prepareInfo());
    await engine.finish!(finishInfo(4_000));
    expect(readFileSync(join(root, "nested/dir/where"), "utf8")).toEndWith(join("nested", "dir"));
  }, 15_000);

  // Mutation captured: not passing info.timeoutMs on (SIGKILL after 30s).
  test("finish kills a child ignoring SIGTERM within the runner's budget", async () => {
    const engine = await spawnEngine({
      command: "python3",
      args: [
        "-c",
        withPid('signal.signal(signal.SIGTERM, signal.SIG_IGN)\nprint("MY_APP_UP", flush=True)'),
        "app.pid",
      ],
    });
    await engine.prepare!(prepareInfo());
    const pid = await readPid(join(root, "app.pid"));
    try {
      await Promise.race([
        engine.finish!(finishInfo(3_000)),
        new Promise((resolve) => setTimeout(resolve, 3_000)),
      ]);
      expect(pidAlive(pid)).toBe(false);
    } finally {
      if (pidAlive(pid)) process.kill(pid, "SIGKILL");
    }
  }, 15_000);

  for (const [name, launch] of [
    ["command", { command: "no-such-command-e2e-tauri" }],
    ["cwd", { command: "python3", cwd: "/no/such/dir-e2e-tauri" }],
  ] as const) {
    test(`a missing ${name} fails prepare with INVALID_STATE`, async () => {
      const engine = await spawnEngine(launch);
      const err = await engine.prepare!(prepareInfo()).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(EngineError);
      expect((err as EngineError).code).toBe("INVALID_STATE");
      expect((err as Error).message).toContain(launch.command);
      expect((err as Error).message).toMatch(/ENOENT|not found/);
      expect((err as Error).message).toContain("run.log");
      await engine.finish!(finishInfo(4_000));
    });
  }

  // Mutation captured: not passing info.signal to the start.
  test("cancelling prepare reports CANCELLED and leaves no child", async () => {
    const engine = await spawnEngine({
      command: "python3",
      args: ["-c", withPid(""), "app.pid"],
    });
    const run = new AbortController();
    const preparing = engine.prepare!(prepareInfo(run.signal)).catch((e: unknown) => e);
    const pid = await readPid(join(root, "app.pid"));
    try {
      const cancelledAt = performance.now();
      run.abort();
      const err = await preparing;
      expect(performance.now() - cancelledAt).toBeLessThan(2_000);
      expect((err as EngineError).code).toBe("CANCELLED");
      expect(pidAlive(pid)).toBe(false);
      await engine.finish!(finishInfo(4_000));
    } finally {
      if (pidAlive(pid)) process.kill(pid, "SIGKILL");
    }
  }, 15_000);

  // Mutation captured: spawning although the run is already cancelled.
  test("a run cancelled before prepare starts nothing", async () => {
    const engine = await spawnEngine({
      command: "python3",
      args: ["-c", withPid(""), "app.pid"],
    });
    const err = await engine.prepare!(prepareInfo(AbortSignal.abort())).catch(
      (e: unknown) => e,
    );
    expect((err as EngineError).code).toBe("CANCELLED");
    expect(() => readFileSync(join(root, "app.pid"))).toThrow();
  });
});
