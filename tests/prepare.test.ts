import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tauri } from "../src/index.ts";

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
