/**
 * A page can lock a field while it is typed in: for a moment, or for good. What
 * is left goes in once the field is unlocked.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { tauri } from "../src/index.ts";

const opened: Array<() => unknown> = [];
const realNow = Date.now;
afterEach(async () => {
  Date.now = realNow;
  for (const close of opened.splice(0).reverse()) await close();
});

/** A clock that only the scripts of the page move, whatever the machine does. */
let now = 0;
const SCRIPT_MS = 100;

/** `answers`: what the page says is left after each script that types. */
async function typing(answers: (string | undefined)[], lockedFor?: string, refusal?: object) {
  const sent: unknown[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request, self) => (self.upgrade(request) ? undefined : new Response("no")),
    websocket: {
      message(ws, raw) {
        const { id, command, args } = JSON.parse(String(raw));
        const reply = (value: unknown) => {
          const data = command === "execute_js" ? { json: JSON.stringify(value) } : value;
          ws.send(JSON.stringify({ id, success: true, data }));
        };
        const script: string = args?.script ?? "";
        const action = /"action":(\{[^}]*\})/.exec(script)?.[1];
        if (command === "list_windows") {
          reply([{ label: "main", title: "Sample App (e2e)" }]);
        } else if (action) {
          sent.push(JSON.parse(action));
          now += SCRIPT_MS;
          const isLast = answers.length === 0;
          const left = isLast ? lockedFor : answers.shift();
          reply(isLast && refusal ? refusal : { ok: true, ...(left ? { left } : {}) });
        } else {
          reply(true);
        }
      },
    },
  });
  opened.push(() => server.stop(true));
  const engine = tauri({
    mode: "attach",
    bridgePort: server.port!,
    expectedTitle: "Sample App (e2e)",
    ready: "true",
  });
  await engine.init!({ signal: new AbortController().signal, log: () => {} } as never);
  now = realNow();
  Date.now = () => now;
  const cancel = new AbortController();
  const context = (timeoutMs: number) => ({ timeoutMs, signal: cancel.signal }) as never;
  return {
    sent,
    cancel: () => cancel.abort(new Error("stop")),
    fill: (timeoutMs = 5_000) =>
      engine.perform!({ id: "n1", revision: "" }, { kind: "fill", value: "abcd" } as never, context(timeoutMs)),
    type: () => engine.keyboard!.type!("abcd", {} as never, context(5_000)),
  };
}

const failure = (work: Promise<unknown>) =>
  work.then(() => "no failure", (e: { code?: string }) => e.code);
const rest = (text: string) => ({ kind: "keyboard-type", text, isRest: true });

describe("a field that the page locks while it is typed in", () => {
  test("gets what is left once it is unlocked", async () => {
    for (const how of ["fill", "type"] as const) {
      const page = await typing(["bcd", "bcd", "cd", undefined]);
      await page[how]();
      expect(page.sent.slice(1)).toEqual([rest("bcd"), rest("bcd"), rest("cd")]);
    }
  });

  test("is not asked again when nothing is left", async () => {
    const page = await typing([undefined]);
    await page.fill();
    expect(page.sent.length).toBe(1);
  });

  test("is left alone when it stays locked for 250 ms", async () => {
    const page = await typing([], "cd");
    await page.fill();
    expect(page.sent.slice(1)).toEqual([rest("cd"), rest("cd"), rest("cd")]);
  });

  test("has the whole wait again after each character that went in", async () => {
    const page = await typing(["bcd", "bcd", "bcd", "cd", "cd", "cd", "d", "d", "d", undefined]);
    await page.fill();
    expect(page.sent.length).toBe(10);
  });

  test("fails the action when there is no time left to wait", async () => {
    const page = await typing([], "cd");
    expect(await failure(page.fill(SCRIPT_MS))).toBe("OPERATION_TIMEOUT");
    expect(page.sent.length).toBe(1);
  });

  test("fails the action when the page refuses what is left", async () => {
    const refusal = { __e2eError: "UNSUPPORTED_CAPABILITY", message: "refused" };
    for (const how of ["fill", "type"] as const) {
      const page = await typing(["cd", "cd"], undefined, refusal);
      expect(await failure(page[how]())).toBe("UNSUPPORTED_CAPABILITY");
    }
  });

  test("gets nothing more after the action is cancelled", async () => {
    for (const how of ["fill", "type"] as const) {
      const page = await typing(Array<string>(5_000).fill("cd"));
      Date.now = () => 0;
      setTimeout(page.cancel, 60);
      expect(await failure(page[how]())).toBe("CANCELLED");
      const { length } = page.sent;
      await Bun.sleep(60);
      expect(page.sent.length).toBe(length);
    }
  });
});
