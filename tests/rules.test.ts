/**
 * Rules that hold for any input, each with 100 random ones (Tear). A failure
 * prints the smallest input and `PBT_REPLAY=…`, which runs that one again.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { EngineError } from "e2e/engine";
import { parsePressKey, performScript } from "../src/perform.ts";
import { parseReaderPayload } from "../src/reader.ts";
import { startScript, syntaxError } from "../src/script.ts";
import { FakeEl, evalInFakeDom, installFakeDom, type FakeDomEnv } from "./fake-dom.ts";

// Characters of one, two and more units, an accent of its own, quotes and ends of line.
const character = gen.constantFrom(..."aZ0 '\"`\\$;{", "é", "e\u0301", "ç", "日", "😀", "👨‍👩‍👧", "\u2028");
const text = gen.array(character, { maxLength: 8 }).map((parts) => parts.join(""));
const lines = gen.array(gen.oneOf(character, gen.constantFrom("\n")), { maxLength: 8 }).map((parts) => parts.join(""));

function inField<T>(tag: string, value: string, run: (el: FakeEl, env: FakeDomEnv) => T): T {
  const env = installFakeDom();
  try {
    const el = env.document.body.append(new FakeEl(tag, env.log, { attrs: {} }));
    Object.assign(el, { value });
    el.stamp("n1");
    return run(el, env);
  } finally {
    env.restore();
  }
}
const act = (action: object) => evalInFakeDom(performScript({ refId: "n1", action: action as never }));

propTest(
  "fill leaves the text in the field, whatever was there, and sends each character as a key",
  property(lines, lines, (before, value) => {
    inField("textarea", before, (el) => {
      const values: unknown[] = [];
      el.addEventListener("input", () => values.push(el.value));
      expect(act({ kind: "fill", value, sensitive: false })).toEqual({ ok: true });
      expect(el.value).toBe(value);
      const characters = Array.from(value);
      expect(el.dispatched.map((event) => event.type)).toEqual([
        ...(before ? ["beforeinput", "input"] : []),
        ...characters.flatMap(() => ["keydown", "keypress", "beforeinput", "input", "keyup"]),
      ]);
      // The page hears of each change after it is there.
      expect(values).toEqual([...(before ? [""] : []), ...characters.map((_, i) => characters.slice(0, i + 1).join(""))]);
    });
  }),
);

// What JSON can say, up to three levels deep.
const leaf = gen.oneOf(gen.constantFrom<unknown>(null, true, false), gen.int({ min: -9, max: 9 }), text);
const deeper = (inner: typeof leaf) =>
  gen.oneOf(
    leaf,
    gen.array(inner, { maxLength: 3 }),
    gen.array(gen.tuple(text, inner), { maxLength: 3 }).map((pairs) => Object.fromEntries(pairs)),
  ) as typeof leaf;
const json = deeper(deeper(leaf));
const after = gen.constantFrom("", ";", ";;", " ;\n", "\n", " // the value", " /* the value */ ", "; // it; too", ";\n/* the; value */ ; // it\n");

function valueOf(script: string): unknown {
  const window = {};
  const outcome = new Function("window", `return ${startScript(script, "s1")}`)(window) as { json?: string };
  return outcome.json === undefined ? outcome : JSON.parse(outcome.json);
}

propTest(
  "a script that is one value gives it, whatever comes after it",
  property(json, after, (value, end) => {
    const script = JSON.stringify(value) + end;
    expect(syntaxError(script)).toBeUndefined();
    expect(valueOf(script)).toEqual(value);
    expect(valueOf(`const it = ${script}\nreturn it`)).toEqual(value);
    // Two statements have no value of their own.
    expect(valueOf(`const it = ${JSON.stringify(value)}; it${end}`)).toBeNull();
  }),
);

propTest(
  "a syntax error says its own line, whatever comes before and after it",
  property(
    gen.array(gen.tuple(text, gen.constantFrom("\n", "\r\n", "\r", "\u2028")), { maxLength: 5 }),
    gen.int({ min: 0, max: 3 }),
    (before, following) => {
      const good = before.map(([value, end]) => `use(${JSON.stringify(value)});${end}`).join("");
      const script = `${good}let 1x = 2;${"\nuse(1);".repeat(following)}`;
      // U+2028 ends a line also inside the quotes.
      const line = 1 + before.length + before.map(([value]) => value).join("").split("\u2028").length - 1;
      expect(syntaxError(script)).toStartWith(`syntax error in line ${line} of the script: `);
      expect(syntaxError(script)).toEndWith("\n  let 1x = 2;");
    },
  ),
);

const MODIFIERS = ["Shift", "Control", "Alt", "Meta"];
const anyKey = gen.array(gen.constantFrom(...MODIFIERS, "Ctrl", "Enter", "a", "é", "+", "", "F1"), { maxLength: 4 });
const goodKey = gen.tuple(gen.uniqueArray(gen.constantFrom(...MODIFIERS), { maxLength: 4 }), gen.constantFrom("Enter", "a", "$", "ArrowUp")).map(([modifiers, name]) => [...modifiers, name]);
propTest(
  "a key is one that the page can send, or is refused with its name",
  property(gen.oneOf(goodKey, anyKey), (parts) => {
    const key = parts.join("+");
    try {
      const parsed = parsePressKey(key);
      const name = parsed.key.kind === "char" ? parsed.key.char : parsed.key.name;
      expect([...parsed.modifiers, name].join("+")).toBe(key);
    } catch (error) {
      if (!(error instanceof EngineError)) throw error;
      expect(error).toMatchObject({ code: "UNSUPPORTED_CAPABILITY", retryable: false });
      expect(error.message).toContain(JSON.stringify(key));
    }
  }),
);

const pixels = gen.int({ min: 1, max: 2000 });
const size = gen.oneOf(json, gen.record({ width: pixels, height: json }) as typeof json, gen.record({ width: json, height: pixels }) as typeof json);
const whole = gen.record({ nodes: gen.array(json, { maxLength: 2 }), truncated: gen.bool(), title: text, url: text, viewport: gen.record({ width: pixels, height: pixels }) });
propTest(
  "what the page answers to a read is a whole payload, or is refused",
  property(gen.oneOf(whole as typeof json, json, gen.record({ nodes: json, truncated: json, title: json, url: json, viewport: size }) as typeof json), (data) => {
    if (data === null || typeof data !== "object") {
      expect(() => parseReaderPayload(data)).toThrow("reader returned no payload");
      return;
    }
    const given = data as Record<string, unknown>;
    const payload = parseReaderPayload(data);
    expect(payload.nodes).toEqual(Array.isArray(given.nodes) ? given.nodes : []);
    expect(payload.truncated).toBe(given.truncated === true);
    expect(payload.title).toBe(typeof given.title === "string" ? given.title : "");
    expect(payload.url).toBe(typeof given.url === "string" ? given.url : "");
    const { width, height } = (given.viewport ?? {}) as Record<string, unknown>;
    const isSize = typeof width === "number" && typeof height === "number";
    expect(payload.viewport).toEqual((isSize ? given.viewport : { width: 0, height: 0 }) as never);
  }),
);
