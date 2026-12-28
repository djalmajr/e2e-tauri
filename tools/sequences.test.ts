/**
 * Runs the models of Tear inside `bun test`, the only place where Bun measures
 * coverage. `bun run test:sequences` runs the same ones without it.
 */
import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { expect, test } from "bun:test";
import { dial, serveTestsOn } from "@anomaly/tear/host";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SEED = process.env.SEQUENCES_SEED ?? "1";

for (const file of readdirSync(`${ROOT}tests`).filter((name) => name.endsWith(".tear.ts"))) {
  test(file, async () => {
    const { default: model } = await import(`${ROOT}tests/${file}`);
    const args = ["test", "--listen", "127.0.0.1:0", "--runs", "40", "--seed", SEED];
    const tear = spawn("node_modules/.bin/tear", args, { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
    const over = new Promise<number | null>((resolve) => tear.on("close", resolve));
    let said = "";
    const place = await new Promise<string[]>((resolve, reject) => {
      tear.on("error", reject);
      void over.then((code) => reject(new Error(`tear ended with ${code} before it listened: ${said}`)));
      for (const output of [tear.stdout, tear.stderr]) {
        output.on("data", (part) => {
          said += part;
          const found = /listening on (\S+) \(TEAR_SOCKET_TOKEN=(\w+)\)/.exec(said);
          if (found !== null) resolve(found.slice(1));
        });
      }
    });
    try {
      const { lines, write, close } = await dial(place[0]!, "main", place[1]);
      await serveTestsOn([model], lines, write);
      close();
      expect(await over).toBe(0);
    } finally {
      // When the connection fails, `tear` says why as it ends.
      await Promise.race([over, sleep(2_000)]);
      tear.kill();
      // So that the replay it prints can be run as it is.
      console.log(said.replaceAll(`--listen ${place[0]}`, `tests/${file}`));
    }
  }, 240_000);
}
