import { describe, expect, test } from "bun:test";
import { pageScript } from "../src/webdriver.ts";

/** Runs what the client sends in a page with a `window` of its own. */
const page = () => {
  const window: Record<string, unknown> = { taps: 0 };
  const ask = (text: string) =>
    new Promise((done) => new Function("window", "done", `(function () { ${text} }).apply(null, [done]);`)(window, done));
  return { window, ask };
};

describe("a script the plugin runs twice", () => {
  for (const [name, script, outcome] of [
    ["that answers", "(() => { window.taps += 1; return window.taps; })()", { json: "1" }],
    ["that fails", "(() => { window.taps += 1; throw new Error('no'); })()", { failed: "no" }],
  ] as const) {
    // Mutation captured: running it again, or not counting the second time.
    test(`${name} has its effect once, and the second answer says so`, async () => {
      const { window, ask } = page();
      const text = pageScript(script, "one");
      expect(await ask(text)).toEqual({ ok: true, value: { times: 1, ...outcome } });
      expect(await ask(text)).toEqual({ ok: true, value: { times: 2, ...outcome } });
      expect(window.taps).toBe(1);
      expect(await ask(pageScript("window.taps", "two"))).toEqual({
        ok: true,
        value: { times: 1, json: "1" },
      });
    });
  }

  // Mutation captured: the names of the guard around the script.
  test("the script sees the names of the page, not those of the guard", async () => {
    const { ask } = page();
    expect(
      await ask(pageScript("[typeof id, typeof run, typeof runs, typeof script, typeof say]", "one")),
    ).toEqual({ ok: true, value: { times: 1, json: JSON.stringify(Array(5).fill("undefined")) } });
  });
});
