/**
 * A page can lock a field while it is typed in: for a moment, or for good. What
 * is left goes in once the field is unlocked.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { tauri } from "../src/index.ts";

const opened: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of opened.splice(0).reverse()) await close();
});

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
        const reply = (data: unknown) => ws.send(JSON.stringify({ id, success: true, data }));
        const script: string = args?.script ?? "";
        const action = /"action":(\{[^}]*\})/.exec(script)?.[1];
        if (command === "list_windows") {
          reply([{ label: "main", title: "Sample App (e2e)" }]);
        } else if (action) {
          sent.push(JSON.parse(action));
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

  test("is left alone when it stays locked", async () => {
    const page = await typing([], "cd");
    const start = Date.now();
    await page.fill();
    expect(Date.now() - start).toBeGreaterThanOrEqual(240);
    expect(Date.now() - start).toBeLessThan(2_000);
    expect(page.sent.at(-1)).toEqual(rest("cd"));
  });

  test("has the whole wait again after each character that went in", async () => {
    const page = await typing([...Array<string>(12).fill("bcd"), ...Array<string>(12).fill("cd"), ...Array<string>(12).fill("d"), undefined]);
    await page.fill();
    expect(page.sent.length).toBe(37);
  });

  test("fails the action when there is no time left to wait", async () => {
    const page = await typing([], "cd");
    expect(await failure(page.fill(100))).toBe("OPERATION_TIMEOUT");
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
      const page = await typing([], "cd");
      setTimeout(page.cancel, 60);
      expect(await failure(page[how]())).toBe("CANCELLED");
      const { length } = page.sent;
      await Bun.sleep(60);
      expect(page.sent.length).toBe(length);
    }
  });
});
