import { randomInt } from "node:crypto";
import { createServer } from "node:net";
import { isPortFree } from "../src/teardown.ts";

const given = new Set<number>();

/**
 * A port that no other program gets by chance before the test uses it: from
 * 32768 up, the systems give the ports to whoever asks for any. A port that is
 * in use on another address counts as taken, as it does for the engine.
 */
export async function freePort(): Promise<number> {
  let why: unknown;
  for (let tries = 0; tries < 100; tries++) {
    // Under Tear, `Math.random` gives the same numbers in each run, and two runs would meet.
    const port = randomInt(20_000, 32_000);
    if (given.has(port)) continue;
    given.add(port);
    const server = createServer();
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", resolve);
      });
    } catch (error) {
      why = error;
      continue;
    }
    await new Promise((resolve) => server.close(resolve));
    if ((await isPortFree("127.0.0.1", port)) && (await isPortFree("::1", port))) return port;
  }
  throw new Error("no free port from 20000 to 31999", { cause: why });
}
