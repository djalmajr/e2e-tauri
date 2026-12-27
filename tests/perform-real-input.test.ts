import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parsePressKey, performScript } from "../src/perform.ts";
import { FakeEl, evalInFakeDom, installFakeDom, type FakeDomEnv, type FakeEvent } from "./fake-dom.ts";

// Each rule here was measured with real input in WebKit, Chromium and Firefox.
let env: FakeDomEnv;
beforeEach(() => {
  env = installFakeDom();
});
afterEach(() => {
  env.restore();
});

type Extra = Record<string, unknown>;
function add(tag: string, attrs: Record<string, string> = {}, extra: Extra = {}, parent: FakeEl = env.document.body): FakeEl {
  const el = new FakeEl(tag, env.log, { attrs });
  Object.assign(el, extra);
  parent.append(el);
  return el;
}
function field(value: string, start: number, end = start, attrs: Record<string, string> = {}, tag = "input"): FakeEl {
  const el = add(tag, attrs, { value });
  el.selectionStart = start;
  el.selectionEnd = end;
  Object.assign(el, {
    selectionDirection: "none",
    setSelectionRange(this: FakeEl & { selectionDirection: string }, from: number, to: number, direction: string) {
      this.selectionStart = from;
      this.selectionEnd = to;
      this.selectionDirection = direction;
    },
  });
  return el;
}
let stamps = 0;
function act(el: FakeEl, action: Extra): Extra {
  const refId = `n${++stamps}`;
  el.stamp(refId);
  const key = action.kind === "press" ? { parsedKey: parsePressKey(String(action.key)) } : {};
  return evalInFakeDom<Extra>(performScript({ refId, action: action as never, ...key }));
}
/** With the defaults of WebView2, or of WebKit. */
function inWebView2<T>(run: () => T): T {
  const window = globalThis.window as unknown as Extra;
  window.webkitRequestFileSystem = () => {};
  try {
    return run();
  } finally {
    delete window.webkitRequestFileSystem;
  }
}
const inWebKit = <T>(run: () => T) => run();
function on<T>(platform: string, run: () => T): T {
  const real = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { platform } });
  try {
    return run();
  } finally {
    if (real) Object.defineProperty(globalThis, "navigator", real);
  }
}
const press = (el: FakeEl, key: string) => act(el, { kind: "press", key });
const sent = (el: FakeEl, type: string) => el.dispatched.filter((event) => event.type === type) as (FakeEvent & Extra)[];
const range = (el: FakeEl) => [el.selectionStart, el.selectionEnd];

describe("text", () => {
  test("a readonly field keeps its text", () => {
    for (const key of ["a", "Space", "Backspace", "Delete"]) {
      const el = field("fixed", 3, 3, {}, "input");
      Object.assign(el, { readOnly: true });
      expect(press(el, key)).toEqual({ ok: true });
      expect([key, el.value, sent(el, "input").length]).toEqual([key, "fixed", 0]);
    }
    const area = field("fixed", 3, 3, {}, "textarea");
    Object.assign(area, { readOnly: true });
    press(area, "Enter");
    expect(area.value).toBe("fixed");
  });

  test("a deletion is announced before it happens, and the page can refuse it", () => {
    const el = field("abc", 2);
    el.addEventListener("beforeinput", () => env.log.push(`before:${el.value}`));
    press(el, "Backspace");
    expect(el.value).toBe("ac");
    expect(env.log).toContain("before:abc");
    expect(sent(el, "beforeinput")[0]?.inputType).toBe("deleteContentBackward");

    const refused = field("abc", 1);
    refused.addEventListener("beforeinput", (event) => event.preventDefault());
    press(refused, "Delete");
    expect([refused.value, sent(refused, "input").length]).toEqual(["abc", 0]);
    expect(sent(refused, "beforeinput")[0]?.inputType).toBe("deleteContentForward");
  });

  test("with nothing to delete, nothing is announced", () => {
    for (const [key, caret] of [["Backspace", 0], ["Delete", 3]] as const) {
      const el = field("abc", caret);
      press(el, key);
      expect([el.value, sent(el, "beforeinput").length, sent(el, "input").length]).toEqual(["abc", 0, 0]);
    }
    const empty = field("", 0);
    expect(act(empty, { kind: "clear" })).toEqual({ ok: true });
    expect(sent(empty, "input").length).toBe(0);
  });

  test("clear is a deletion too, which the page can refuse", () => {
    const el = field("abc", 0);
    act(el, { kind: "clear" });
    expect([el.value, sent(el, "beforeinput").length, sent(el, "input").length]).toEqual(["", 1, 1]);
    const refused = field("abc", 0);
    refused.addEventListener("beforeinput", (event) => event.preventDefault());
    act(refused, { kind: "clear" });
    expect([refused.value, sent(refused, "input").length]).toEqual(["abc", 0]);
  });

  test("Enter in a textarea is a line break", () => {
    const area = field("ab", 1, 1, {}, "textarea");
    press(area, "Enter");
    expect(area.value).toBe("a\nb");
    expect([sent(area, "input")[0]?.inputType, sent(area, "input")[0]?.data]).toEqual(["insertLineBreak", null]);
  });
});

describe("change", () => {
  const heard = (el: FakeEl) => {
    const log: string[] = [];
    for (const type of ["change", "blur"]) el.addEventListener(type, () => log.push(type));
    return log;
  };
  const type = (el: FakeEl, text: string) => {
    for (const ch of text) press(el, ch);
  };

  test("comes when the field is left, before the blur, and once", () => {
    const el = field("", 0);
    const next = add("button");
    const log = heard(el);
    type(el, "ab");
    expect(log).toEqual([]);
    press(el, "Tab");
    expect(log).toEqual(["change", "blur"]);
    expect(sent(el, "change")[0]?.bubbles).toBe(true);
    expect(env.document.activeElement).toBe(next);
    press(next, "Shift+Tab");
    press(el, "Tab");
    expect(log).toEqual(["change", "blur", "blur"]);
  });

  test("does not come when the text is what it was", () => {
    const el = field("x", 1);
    add("button");
    const log = heard(el);
    press(el, "a");
    press(el, "Backspace");
    press(el, "Tab");
    expect(log).toEqual(["blur"]);
  });

  test("comes with fill, clear and a deletion", () => {
    for (const edit of [{ kind: "fill", value: "new" }, { kind: "clear" }, { kind: "press", key: "Backspace" }]) {
      const el = field("old", 3);
      const log = heard(el);
      act(el, edit);
      act(add("button"), { kind: "tap" });
      expect([edit.kind, ...log]).toEqual([edit.kind, "change", "blur"]);
    }
  });

  test("comes before Enter submits, with a form or without", () => {
    const form = add("form");
    const el = new FakeEl("input", env.log, { value: "" });
    form.append(el);
    let submitted = -1;
    Object.assign(form, { requestSubmit: () => { submitted = sent(el, "change").length; } });
    type(el, "a");
    press(el, "Enter");
    expect(submitted).toBe(1);
    press(el, "Enter");
    expect(sent(el, "change").length).toBe(1);
    const alone = field("", 0);
    type(alone, "a");
    press(alone, "Enter");
    expect(sent(alone, "change").length).toBe(1);
  });

  test("comes when the page takes the focus away, and not from a field that is gone", () => {
    // As WebKitGTK 2.54 does behind other windows.
    FakeEl.focusEvents = ["focusout"];
    const el = field("", 0);
    el.addEventListener("input", () => el.blur());
    type(el, "a");
    expect(sent(el, "change").length).toBe(1);
    FakeEl.focusEvents = ["blur"];
    const elsewhere = field("", 0);
    elsewhere.addEventListener("input", () => elsewhere.blur());
    type(elsewhere, "a");
    expect(sent(elsewhere, "change").length).toBe(1);

    const gone = field("", 0);
    type(gone, "a");
    // Without a blur, as when the page removes it.
    env.document.activeElement = null;
    const other = field("", 0);
    type(other, "b");
    expect([...(gone.listeners.blur ?? []), ...(gone.listeners.focusout ?? [])]).toEqual([]);
  });

  test("the page can send the focus elsewhere when it hears of it", () => {
    const el = field("", 0);
    add("button");
    const chosen = add("input", { id: "chosen" });
    let before: unknown;
    el.addEventListener("change", () => {
      before = env.document.activeElement;
      chosen.focus();
    });
    type(el, "a");
    expect(press(el, "Tab")).toEqual({ ok: true });
    expect(env.document.activeElement).toBe(chosen);
    // It hears of it while the field still has the focus.
    expect(before).toBe(el);
  });

  test("the next field gets the focus when the page takes this one away", () => {
    for (const key of ["tap", "Tab"]) {
      env.document.body.children.length = 0;
      const el = field("", 0);
      const next = add("input");
      el.addEventListener("change", () => {
        env.document.body.children.splice(env.document.body.children.indexOf(el), 1);
        env.document.activeElement = env.document.body;
      });
      type(el, "a");
      if (key === "tap") act(next, { kind: "tap" });
      else press(el, key);
      expect([key, env.document.activeElement === next]).toEqual([key, true]);
      // It is gone, so it hears of nothing more.
      expect(sent(el, "blur").length).toBe(0);
    }
  });

  test("an arrow in a number is a change, whatever the page makes of the value", () => {
    const el = add("input", { type: "range" }, { value: "40" });
    el.addEventListener("input", () => { el.value = "40"; });
    // A page can listen around the field.
    const bubbles: boolean[] = [];
    el.addEventListener("change", (event) => bubbles.push((event as unknown as Event).bubbles));
    press(el, "ArrowRight");
    expect(bubbles).toEqual([true]);
    // What was typed before it is in the same change.
    for (const run of [inWebKit, inWebView2]) {
      const typed = add("input", { type: "number" }, { value: "" });
      run(() => act(typed, { kind: "fill", value: "1" }));
      run(() => press(typed, "ArrowUp"));
      run(() => act(add("button"), { kind: "tap" }));
      expect(sent(typed, "change").length).toBe(1);
    }
  });

  test("an arrow that takes back what was typed is no change", () => {
    // What counts is where the arrow goes, not what the page puts there.
    for (const [typed, arrows, page, changes] of [["0", 1, null, []], ["0", 2, null, ["2"]], ["5", 1, null, ["6"]], ["0", 1, "7", []], ["5", 1, "1", ["1"]]] as const) {
      const el = add("input", { type: "number", value: "1" }, { value: "1" });
      act(el, { kind: "fill", value: typed });
      if (page) el.addEventListener("input", () => { el.value = page; });
      const heard: string[] = [];
      el.addEventListener("change", () => heard.push(el.value));
      for (let i = 0; i < arrows; i++) press(el, "ArrowUp");
      act(add("button"), { kind: "tap" });
      expect([typed, arrows, page, heard]).toEqual([typed, arrows, page, [...changes]]);
    }
    // WebKit starts again from what the page wrote, or from a field with nothing.
    for (const [run, changes] of [[inWebKit, 1], [inWebView2, 0]] as const) {
      for (const how of ["written", "emptied"]) {
        const el = add("input", { type: "number", value: "1" }, { value: "1" });
        if (how === "written") el.addEventListener("input", () => { if (el.value === "5") el.value = "0"; });
        run(() => act(el, how === "written" ? { kind: "fill", value: "5" } : { kind: "clear" }));
        run(() => press(el, "ArrowUp"));
        expect([how, el.value, sent(el, "change").length]).toEqual([how, "1", changes]);
      }
    }
    // Without typing, there and back are two.
    const el = add("input", { type: "number", value: "1" }, { value: "1" });
    press(el, "ArrowUp");
    press(el, "ArrowDown");
    expect(sent(el, "change").length).toBe(2);
    // Nor does it matter what another field, which is gone, had at the start.
    type(field("2", 1), "a");
    env.document.activeElement = null;
    press(el, "ArrowUp");
    expect([el.value, sent(el, "change").length]).toEqual(["2", 3]);
  });

  test("a field that the page locks takes nothing more", () => {
    for (const how of ["disabled", "readOnly"] as const) {
      const el = field("", 0);
      el.addEventListener("input", () => { if (el.value.length === 2) (el as unknown as Extra)[how] = true; });
      expect(act(el, { kind: "fill", value: "abcd" })).toEqual({ ok: true, left: "cd" });
      expect([how, el.value]).toEqual([how, "ab"]);
      // Nor does it hear of the keys that are left.
      expect(sent(el, "keydown").length).toBe(2);
      const goOn = () => act(el, { kind: "keyboard-type", text: "cd", isRest: true });
      expect(goOn()).toEqual({ ok: true, left: "cd" });
      (el as unknown as Extra)[how] = false;
      expect([goOn(), el.value]).toEqual([{ ok: true }, "abcd"]);
    }
    // What is left goes to the focus, which this field does not have.
    const hidden = field("", 0);
    hidden.focus = () => {};
    hidden.addEventListener("input", () => { (hidden as unknown as Extra).readOnly = true; });
    expect(act(hidden, { kind: "fill", value: "ab" })).toEqual({ ok: true });
    // It goes only where text goes, and there has to be a field to begin with.
    const box = add("input", { type: "checkbox" });
    env.document.activeElement = box;
    expect(act(box, { kind: "keyboard-type", text: "cd", isRest: true })).toEqual({ ok: true, left: "cd" });
    env.document.activeElement = env.document.body;
    expect(act(box, { kind: "keyboard-type", text: "cd" })).toMatchObject({ __e2eError: "NOT_ACTIONABLE" });
  });

  test("what is left goes to the field that lost the focus by being disabled, in WebKit", () => {
    // Where the focus went, whether the field is still in the page, and who gets it.
    for (const [run, focus, isConnected, value] of [
      [inWebKit, "nowhere", true, "abcd"],
      [inWebKit, "nowhere", false, "ab"],
      [inWebKit, "button", true, "ab"],
      [inWebView2, "nowhere", true, "ab"],
    ] as const) {
      const el = Object.assign(field("", 0), { isConnected });
      const locked = el as unknown as Extra;
      el.addEventListener("input", () => { locked.disabled = el.value === "ab"; });
      run(() => act(el, { kind: "fill", value: "abcd" }));
      env.document.activeElement = focus === "nowhere" ? env.document.body : add("button");
      const goOn = () => run(() => act(el, { kind: "keyboard-type", text: "cd", isRest: true }));
      expect(goOn()).toEqual({ ok: true, left: "cd" });
      locked.disabled = false;
      expect(goOn()).toEqual(value === "abcd" ? { ok: true } : { ok: true, left: "cd" });
      expect([focus, isConnected, el.value]).toEqual([focus, isConnected, value]);
    }
  });

  test("a field that is locked when a key goes down does not take it", () => {
    const el = field("", 0);
    el.addEventListener("keydown", (e) => { if ((e as unknown as { key: string }).key === "c") (el as unknown as Extra).readOnly = true; });
    expect(act(el, { kind: "fill", value: "abcd" })).toEqual({ ok: true, left: "d" });
    expect(el.value).toBe("ab");
  });

  test("WebView2 counts from the first value, also when the page writes in between", () => {
    inWebView2(() => {
      const el = field("", 0);
      el.addEventListener("input", () => { if (el.value === "a") el.value = "A"; });
      type(el, "a");
      el.selectionStart = el.selectionEnd = 1;
      type(el, "b");
      press(el, "Backspace");
      act(add("button"), { kind: "tap" });
      expect([el.value, sent(el, "change").length]).toEqual(["A", 1]);
    });
  });

  test("a value that the page writes counts in WebView2, and is where WebKit begins again", () => {
    const upper = (el: FakeEl) => el.addEventListener("input", () => { el.value = el.value.toUpperCase(); });
    for (const [run, times] of [[inWebKit, 0], [inWebView2, 1]] as const) {
      const el = field("", 0);
      upper(el);
      run(() => type(el, "a"));
      run(() => act(add("button"), { kind: "tap" }));
      expect(sent(el, "change").length).toBe(times);
    }
    const more = field("", 0);
    more.addEventListener("input", () => { if (more.value === "a") more.value = "A"; });
    type(more, "a");
    more.selectionStart = more.selectionEnd = 1;
    type(more, "b");
    press(more, "Backspace");
    act(add("button"), { kind: "tap" });
    expect([more.value, sent(more, "change").length]).toEqual(["A", 0]);
  });

  test("a search emptied by Escape has changed", () => {
    const el = add("input", { type: "search" }, { value: "abc" });
    inWebView2(() => press(el, "Escape"));
    inWebView2(() => act(add("button"), { kind: "tap" }));
    expect(sent(el, "change").length).toBe(1);
  });
});

describe("room", () => {
  test("a field takes no more than its maxlength", () => {
    const short = (value: string, start: number, end = start, tag = "input", attrs: Record<string, string> = {}) =>
      Object.assign(field(value, start, end, attrs, tag), { maxLength: 3 });
    const filled = short("", 0);
    expect(act(filled, { kind: "fill", value: "abcde" })).toEqual({ ok: true });
    expect([filled.value, sent(filled, "beforeinput").length, sent(filled, "input").length, sent(filled, "keyup").length]).toEqual(["abc", 5, 3, 5]);
    const full = short("abc", 3);
    expect(press(full, "d")).toEqual({ ok: true });
    expect([full.value, sent(full, "input").length]).toEqual(["abc", 0]);
    const replaced = short("abc", 1, 2);
    press(replaced, "d");
    expect(replaced.value).toBe("adc");
    const area = short("abc", 3, 3, "textarea");
    press(area, "Enter");
    expect(area.value).toBe("abc");
    // An emoji takes the room of two.
    const emoji = short("", 0);
    act(emoji, { kind: "fill", value: "ab😀c" });
    expect(emoji.value).toBe("abc");
    // It means nothing for a number.
    const number = Object.assign(add("input", { type: "number" }, { value: "" }), { maxLength: 1 });
    act(number, { kind: "fill", value: "12" });
    expect(number.value).toBe("12");
    const free = Object.assign(field("abc", 3), { maxLength: -1 });
    press(free, "d");
    expect(free.value).toBe("abcd");
  });

  test("typing goes on in the field the page moves to", () => {
    const fields = [0, 1, 2].map(() => add("input", { type: "number" }));
    fields.forEach((el, i) => el.addEventListener("input", () => { if (el.value) fields[i + 1]?.focus(); }));
    act(fields[0]!, { kind: "fill", value: "1234" });
    expect(fields.map((el) => el.value)).toEqual(["1", "2", "34"]);
    // A button takes no text, nor does a page without a focus.
    for (const [tag, attrs] of [["button", {}], ["input", { type: "submit", value: "Send" }], ["input", { type: "checkbox" }], ["body", {}]] as const) {
      const from = field("", 0);
      const to = tag === "body" ? env.document.body : add(tag, attrs, "value" in attrs ? { value: attrs.value } : {});
      const before = to.value;
      from.addEventListener("input", () => { env.document.activeElement = to; });
      // Without a focus, the page is given a moment to choose one.
      expect(act(from, { kind: "fill", value: "abc" })).toEqual(tag === "body" ? { ok: true, left: "bc" } : { ok: true });
      expect([tag, from.value, to.value]).toEqual([tag, "a", before]);
    }
  });

  test("what was typed in one number is not added to the next", () => {
    const strict = () => {
      const el = add("input", { type: "number" });
      let shown = "";
      Object.defineProperty(el, "value", { get: () => shown, set: (next: string) => { shown = /^-?\d+$/.test(next) ? next : ""; } });
      return el;
    };
    const [one, two] = [strict(), strict()];
    one.addEventListener("input", () => two.focus());
    act(one, { kind: "fill", value: "-5" });
    expect([one.value, two.value]).toEqual(["", "5"]);
  });
});

describe("numbers", () => {
  /** Shows only a complete number, as a browser does. */
  function numberField(value: string, attrs: Record<string, string> = {}, type = "number"): FakeEl {
    const el = add("input", { type, ...attrs });
    let shown = value;
    Object.defineProperty(el, "value", {
      get: () => shown,
      set: (next: string) => {
        shown = /^-?\d+(\.\d+)?(e[-+]?\d+)?$/i.test(next) ? next : "";
      },
    });
    return el;
  }

  test("a number is typed a character at a time", () => {
    for (const [typed, value] of [["-1.5", "-1.5"], ["0.25", "0.25"], ["1e3", "1e3"], ["x1y2", "12"]] as const) {
      const el = numberField("5");
      expect(act(el, { kind: "fill", value: typed })).toEqual({ ok: true });
      expect(el.value).toBe(value);
    }
  });

  test("an e-mail keeps a space until something follows it", () => {
    const el = add("input", { type: "email" });
    let shown = "";
    Object.defineProperty(el, "value", { get: () => shown, set: (next: string) => { shown = next.trim(); } });
    act(el, { kind: "fill", value: "a b" });
    expect(el.value).toBe("a b");
  });

  test("a letter is a key all the same", () => {
    const el = numberField("");
    act(el, { kind: "fill", value: "x" });
    expect(["keydown", "keyup", "beforeinput", "input"].map((type) => sent(el, type).length)).toEqual([1, 1, 0, 0]);
  });

  test("what the page puts in the field meanwhile is where typing goes on", () => {
    const el = numberField("");
    el.addEventListener("input", () => {
      if (el.value === "12") el.value = "9";
    });
    act(el, { kind: "fill", value: "123" });
    expect(el.value).toBe("93");
  });

  test("the arrows go to the next value allowed, counted from min", () => {
    for (const [value, attrs, key, next] of [
      ["5", { min: "0", max: "10", step: "2" }, "ArrowUp", "6"],
      ["5", { min: "0", max: "10", step: "2" }, "ArrowDown", "4"],
      ["9", { min: "0", max: "10", step: "3" }, "ArrowUp", "9"],
      ["4", { min: "1", step: "2" }, "ArrowUp", "5"],
      ["0", { min: "0" }, "ArrowDown", "0"],
      ["0.2", { step: "0.1", value: "0.2" }, "ArrowUp", "0.3"],
      ["0.3", { step: "0.1" }, "ArrowUp", "0.4"],
      ["0.07", { step: "0.01" }, "ArrowDown", "0.06"],
      ["0.25", { step: "0.5", value: "0.25" }, "ArrowUp", "0.75"],
      ["1735041600123", {}, "ArrowUp", "1735041600124"],
      ["12345678901.23", { step: "0.01" }, "ArrowDown", "12345678901.22"],
      ["2e-7", { step: "1e-7" }, "ArrowUp", "3e-7"],
      ["15", { max: "10" }, "ArrowUp", "15"],
      ["15", { max: "10" }, "ArrowDown", "10"],
      ["-3", { min: "0" }, "ArrowDown", "-3"],
      ["", { max: "-5" }, "ArrowUp", "-5"],
      ["5", { step: "2", value: "5" }, "ArrowUp", "7"],
    ] as const) {
      const el = numberField(value, attrs as unknown as Record<string, string>);
      press(el, key);
      expect([key, value, el.value]).toEqual([key, value, next]);
      expect([sent(el, "input").length, sent(el, "change").length]).toEqual(next === value ? [0, 0] : [1, 1]);
      if (next !== value) expect(sent(el, "input")[0]?.composed).toBe(true);
    }
  });

  test("fill sends events that cross a shadow root", () => {
    const el = field("", 0);
    act(el, { kind: "fill", value: "a" });
    expect([sent(el, "beforeinput")[0]?.composed, sent(el, "input")[0]?.composed]).toEqual([true, true]);
  });

  test("a value past the last step is not out of the limits", () => {
    const el = numberField("9.5", { min: "0", max: "10", step: "3" });
    press(el, "ArrowUp");
    expect(el.value).toBe("9");
  });

  test("only the up and down arrows change a number, and all of them a range", () => {
    for (const [key, moved] of [["ArrowLeft", "4"], ["ArrowRight", "6"], ["Home", "0"], ["End", "10"]] as const) {
      const number = numberField("5", { min: "0", max: "10" });
      press(number, key);
      expect([key, number.value]).toEqual([key, "5"]);
      const slider = numberField("5", { min: "0", max: "10" }, "range");
      press(slider, key);
      expect([key, slider.value]).toEqual([key, moved]);
    }
    const fixed = numberField("5");
    Object.assign(fixed, { readOnly: true });
    press(fixed, "ArrowUp");
    expect(fixed.value).toBe("5");
  });
});

describe("the caret", () => {
  const text = "one\nthree\nfour";
  test("the arrows, Home and End go by lines in a textarea", () => {
    for (const [from, key, to] of [
      [6, "Home", 4],
      [6, "End", 9],
      [6, "ArrowUp", 2],
      [9, "ArrowUp", 3],
      [6, "ArrowDown", 12],
      [9, "ArrowDown", 14],
      [1, "ArrowDown", 5],
      [2, "ArrowUp", 0],
      [12, "ArrowDown", 14],
      [4, "ArrowLeft", 3],
      [3, "ArrowRight", 4],
    ] as const) {
      const area = field(text, from, from, {}, "textarea");
      press(area, key);
      expect([from, key, ...range(area)]).toEqual([from, key, to, to]);
    }
    const line = field("hello", 3);
    press(line, "Home");
    expect(range(line)).toEqual([0, 0]);
  });

  test("without Shift, a selection closes at the side of the arrow", () => {
    for (const [key, at] of [["ArrowLeft", 1], ["ArrowRight", 3]] as const) {
      const el = field("hello", 1, 3);
      press(el, key);
      expect(range(el)).toEqual([at, at]);
    }
  });

  test("Shift selects, and the end where it began stays", () => {
    const el = field("hello", 2);
    press(el, "Shift+ArrowLeft");
    expect(range(el)).toEqual([1, 2]);
    press(el, "Shift+ArrowLeft");
    expect(range(el)).toEqual([0, 2]);
    press(el, "Shift+End");
    expect(range(el)).toEqual([2, 5]);
  });
});

describe("keys and focus", () => {
  test("the key goes up where the focus went", () => {
    const from = add("input");
    const to = add("input");
    press(from, "Tab");
    expect([sent(from, "keyup").length, sent(to, "keyup").length]).toEqual([0, 1]);
  });

  test("Space is a character, and presses a button when it goes up", () => {
    const text = field("ab", 1);
    text.addEventListener("keypress", (event) => event.preventDefault());
    press(text, "Space");
    expect([text.value, sent(text, "keypress")[0]?.key]).toEqual(["ab", " "]);
    const button = add("button");
    button.addEventListener("keypress", (event) => event.preventDefault());
    press(button, "Space");
    expect(button.clickCount).toBe(1);
    const left = add("button");
    left.addEventListener("keydown", () => text.focus());
    press(left, "Space");
    expect([left.clickCount, sent(text, "keyup").length]).toEqual([0, 2]);
  });

  test("events of the keyboard cross a shadow root", () => {
    const el = field("", 0);
    press(el, "a");
    for (const type of ["keydown", "keypress", "keyup", "beforeinput", "input"]) {
      expect([type, sent(el, type)[0]?.composed]).toEqual([type, true]);
    }
  });

  test("Tab stops once in a group of radios", () => {
    const radio = (id: string, name: string, checked = false) => add("input", { type: "radio", name, id }, { name, checked });
    const stops: (string | undefined)[] = [];
    const go = (from: FakeEl, key: string) => {
      expect(press(from, key)).toEqual({ ok: true });
      stops.push((env.document.activeElement as FakeEl | null)?.id);
      return env.document.activeElement as FakeEl;
    };
    const first = add("input", { id: "first" });
    const notChecked = radio("a1", "a");
    radio("a2", "a", true);
    radio("a3", "a");
    radio("b1", "b");
    radio("b2", "b");
    add("input", { id: "last" });
    let now = first;
    for (let i = 0; i < 3; i++) now = go(now, "Tab");
    expect(stops).toEqual(["a2", "b1", "last"]);
    for (let i = 0; i < 3; i++) now = go(now, "Shift+Tab");
    expect(stops.slice(3)).toEqual(["b2", "a2", "first"]);
    // From one that is not checked, it leaves the group all the same.
    go(notChecked, "Tab");
    expect(stops.at(-1)).toBe("b1");
  });

  test("a group of radios is one form, one root and one name", () => {
    const radio = (id: string, parent: FakeEl, extra: Extra = {}, name = "a") =>
      add("input", { type: "radio", id, ...(name ? { name } : {}) }, { name, ...extra }, parent);
    const after = (from: FakeEl, key = "Tab") => {
      expect(press(from, key)).toEqual({ ok: true });
      return (env.document.activeElement as FakeEl | null)?.id;
    };
    const one = add("form");
    const two = add("form");
    const first = radio("one", one);
    radio("two", two, { checked: true });
    expect(after(first)).toBe("two");

    const host = add("div");
    const inside = new FakeEl("input", env.log, { attrs: { type: "radio", name: "s", id: "inside" } });
    Object.assign(inside, { name: "s" });
    host.appendToShadow(inside);
    const outside = radio("outside", env.document.body, {}, "s");
    after(outside, "Shift+Tab");
    expect(host.shadowRoot?.activeElement).toBe(inside);

    const loose = radio("loose1", env.document.body, {}, "");
    radio("loose2", env.document.body, {}, "");
    expect(after(loose)).toBe("loose2");
  });

  test("a radio with a tabindex keeps its place in the order", () => {
    add("input", { id: "second", tabindex: "2" }, { tabIndex: 2 });
    const from = add("input", { type: "radio", name: "a", tabindex: "1" }, { name: "a", tabIndex: 1 });
    add("input", { type: "radio", name: "a" }, { name: "a" });
    add("input", { id: "last" });
    press(from, "Tab");
    expect((env.document.activeElement as FakeEl | null)?.id).toBe("second");
  });

  test("the first of a group that takes the focus is its stop", () => {
    const start = add("input");
    const radio = (id: string, extra: Extra) => add("input", { type: "radio", name: "a", id }, { name: "a", ...extra });
    radio("off", { disabled: true });
    radio("on", {});
    add("input", { id: "end" });
    press(start, "Tab");
    expect((env.document.activeElement as FakeEl | null)?.id).toBe("on");
  });

  test("a checked radio that takes no focus takes its group out in WebKit, not in WebView2", () => {
    for (const [run, stop] of [[inWebKit, "end"], [inWebView2, "free"]] as const) {
      env.document.body.children.length = 0;
      const start = add("input");
      add("input", { type: "radio", name: "a", id: "free" }, { name: "a" });
      add("input", { type: "radio", name: "a", id: "off" }, { name: "a", checked: true, disabled: true });
      add("input", { id: "end" });
      run(() => press(start, "Tab"));
      expect((env.document.activeElement as FakeEl | null)?.id).toBe(stop);
    }
  });

  function dialog(attrs: Record<string, string> = {}) {
    const box = add("dialog", attrs);
    box.modal = true;
    let closed = 0;
    Object.assign(box, { close: () => { closed++; box.modal = false; } });
    return { box, inside: add("button", {}, {}, box), closed: () => closed };
  }

  test("Escape closes the modal dialog, which can refuse", () => {
    const open = dialog();
    press(open.inside, "Escape");
    expect([open.closed(), sent(open.box, "cancel").length]).toEqual([1, 1]);
    const refused = dialog();
    refused.box.addEventListener("cancel", (event) => event.preventDefault());
    press(refused.inside, "Escape");
    const [cancel] = sent(refused.box, "cancel");
    expect([refused.closed(), cancel?.bubbles, cancel?.cancelable]).toEqual([0, false, true]);
    refused.box.modal = false;
    const never = dialog({ closedby: "none" });
    press(never.inside, "Escape");
    expect([never.closed(), sent(never.box, "cancel").length]).toEqual([0, 0]);
    never.box.modal = false;
    const taken = dialog();
    taken.inside.addEventListener("keydown", (event) => event.preventDefault());
    press(taken.inside, "Escape");
    expect(taken.closed()).toBe(0);
  });

  test("Escape closes a popover before the dialog under it, unless it is manual", () => {
    const { inside, box, closed } = dialog();
    const popover = add("div", {}, { popover: "manual", popoverOpen: true }, box);
    let hidden = 0;
    Object.assign(popover, { hidePopover: () => { hidden++; popover.popoverOpen = false; } });
    Object.assign(popover, { popover: "auto" });
    press(inside, "Escape");
    expect([hidden, closed()]).toEqual([1, 0]);
    Object.assign(popover, { popover: "manual", popoverOpen: true });
    press(inside, "Escape");
    expect([hidden, closed()]).toEqual([1, 1]);
  });
});

describe("Escape", () => {
  function popover(id: string, parent: FakeEl = env.document.body, kind = "auto") {
    const el = add("div", { id }, { popover: kind, popoverOpen: true }, parent);
    Object.assign(el, { hidePopover: () => { el.popoverOpen = false; } });
    return el;
  }
  const open = (...all: FakeEl[]) => all.filter((el) => el.popoverOpen || el.modal).map(({ id }) => id);

  test("closes the popover inside before the one around it, wherever they are in the page", () => {
    const inner = popover("inner");
    const outer = popover("outer");
    add("button", { popovertarget: "inner" }, {}, outer);
    press(add("button"), "Escape");
    expect(open(inner, outer)).toEqual(["outer"]);

    const around = popover("around");
    outer.popoverOpen = false;
    const within = popover("within", around);
    press(add("button"), "Escape");
    expect(open(around, within)).toEqual(["around"]);
  });

  test("a button that closes the outer popover does not hide the inner one", () => {
    const outer = popover("outer");
    add("button", { popovertarget: "inner" }, {}, outer);
    const inner = popover("inner", outer);
    add("button", { popovertarget: "outer", popovertargetaction: "hide" }, {}, inner);
    press(add("button"), "Escape");
    expect(open(outer, inner)).toEqual(["outer"]);
    env.document.body.children.length = 0;
    const first = popover("first");
    add("button", { popovertarget: "second", popovertargetaction: "hide" }, {}, first);
    const second = popover("second");
    add("button", { popovertarget: "first" }, {}, second);
    press(add("button"), "Escape");
    expect(open(first, second)).toEqual(["second"]);
    env.document.body.children.length = 0;
    env.document.body.append(outer);
    // Each one opens the other: one closes all the same.
    inner.popoverOpen = true;
    add("button", { popovertarget: "outer" }, {}, inner).parentElement?.children.reverse();
    press(add("button"), "Escape");
    expect(open(outer, inner).length).toBe(1);
  });

  test("closes a dialog that is not modal only when it says so", () => {
    for (const [closedby, closes] of [["any", 1], ["closerequest", 1], ["none", 0], ["", 0]] as const) {
      env.document.body.children.length = 0;
      let closed = 0;
      const box = add("dialog", closedby ? { closedby } : {}, { open: true, close: () => closed++ });
      press(add("button", {}, {}, box), "Escape");
      expect([closedby, closed]).toEqual([closedby, closes]);
    }
    let shut = 0;
    add("dialog", { closedby: "any" }, { open: false, close: () => shut++ });
    press(add("button"), "Escape");
    expect(shut).toBe(0);
  });

  test("closes a hint, and leaves what is closed or behind the dialog", () => {
    const hint = popover("hint", env.document.body, "hint");
    const closed = popover("closed");
    closed.popoverOpen = false;
    let asked = 0;
    Object.assign(closed, { hidePopover: () => { asked++; } });
    press(add("button"), "Escape");
    expect([open(hint), asked]).toEqual([[], 0]);

    const behind = popover("behind");
    const box = add("dialog", { id: "box" }, { modal: true });
    Object.assign(box, { close: () => { box.modal = false; } });
    press(add("button", {}, {}, box), "Escape");
    expect(open(behind, box)).toEqual(["behind"]);
  });

  test("empties a search first in WebView2", () => {
    const search = (extra: Extra = {}) => {
      const box = add("dialog", {}, { modal: true });
      Object.assign(box, { close: () => { box.modal = false; } });
      return { box, el: add("input", { type: "search" }, { value: "abc", ...extra }, box) };
    };
    const { box, el } = search();
    inWebView2(() => press(el, "Escape"));
    expect([el.value, box.modal, sent(el, "input").length, sent(el, "search").length]).toEqual(["", true, 1, 1]);
    inWebView2(() => press(el, "Escape"));
    expect(box.modal).toBe(false);
    const fixed = search({ readOnly: true });
    inWebView2(() => press(fixed.el, "Escape"));
    expect([fixed.el.value, fixed.box.modal]).toEqual(["abc", false]);
    const webkit = search();
    inWebKit(() => press(webkit.el, "Escape"));
    expect([webkit.el.value, webkit.box.modal]).toEqual(["abc", false]);
  });
});

describe("the pointer", () => {
  test("a page that refuses the pointer gets no mouse events, and the focus stays", () => {
    for (const kind of ["tap", "secondaryTap"]) {
      const before = add("input");
      before.focus();
      const el = add("button");
      el.addEventListener("pointerdown", (event) => event.preventDefault());
      act(el, { kind });
      expect(["pointerup", "mousedown", "mouseup"].map((type) => sent(el, type).length)).toEqual([1, 0, 0]);
      // The other button gives the focus all the same.
      expect(env.document.activeElement).toBe(kind === "tap" ? before : el);
    }
  });

  test("the other button leaves the focus when the page refuses it, and says what is down", () => {
    const before = add("input");
    before.focus();
    const el = add("button");
    el.addEventListener("mousedown", (event) => event.preventDefault());
    on("MacIntel", () => act(el, { kind: "secondaryTap" }));
    expect(env.document.activeElement).toBe(before);
    const seen = (type: string) => [sent(el, type)[0]?.button, sent(el, type)[0]?.buttons];
    expect(["pointerdown", "mousedown", "contextmenu", "pointerup", "mouseup"].map(seen)).toEqual([[2, 2], [2, 2], [2, 2], [2, 0], [2, 0]]);
    const late = add("button");
    on("Win32", () => act(late, { kind: "secondaryTap" }));
    expect(sent(late, "contextmenu")[0]?.buttons).toBe(0);
  });

  test("a component that keeps the pointer has it until it goes up", () => {
    const view = env.document.defaultView as unknown as Extra;
    const real = { setPointerCapture() {}, releasePointerCapture() {}, hasPointerCapture: () => false };
    view.Element = { prototype: real };
    const kept = { ...real };
    // What the page calls on an element is on its prototype.
    const own = (name: keyof typeof real) => function (this: FakeEl, id: number) {
      return (real[name] as (this: FakeEl, id: number) => unknown).call(this, id);
    };
    const slider = add("div", {}, { setPointerCapture: own("setPointerCapture"), hasPointerCapture: own("hasPointerCapture"), releasePointerCapture: own("releasePointerCapture") });
    const thumb = add("span", {}, {}, slider);
    const log: unknown[] = [];
    for (const type of ["gotpointercapture", "pointerup", "lostpointercapture"]) {
      slider.addEventListener(type, () => log.push(type, (slider as unknown as Extra & { hasPointerCapture(id: number): boolean }).hasPointerCapture(1)));
    }
    thumb.addEventListener("pointerdown", (event) => (slider as unknown as { setPointerCapture(id: number): void }).setPointerCapture(event.pointerId));
    try {
      act(thumb, { kind: "tap" });
    } finally {
      delete view.Element;
    }
    expect(log).toEqual(["gotpointercapture", true, "pointerup", true, "lostpointercapture", false]);
    expect(sent(slider, "pointerup").length).toBe(1);
    expect({ ...real }).toEqual(kept);
  });

  test("moves with no button, and presses with one", () => {
    const parent = add("div");
    const el = add("button", {}, {}, parent);
    act(el, { kind: "tap" });
    expect([sent(el, "pointermove")[0]?.button, sent(el, "pointerdown")[0]?.pressure]).toEqual([-1, 0.5]);
    expect(sent(el, "pointerenter")[0]?.composed).toBe(false);
  });

  test("says that it is a mouse, and which button is down", () => {
    const el = add("button");
    act(el, { kind: "tap" });
    const seen = (type: string) => {
      const event = sent(el, type)[0];
      return [event?.pointerType, event?.isPrimary, event?.buttons, event?.composed];
    };
    expect(seen("pointerdown")).toEqual(["mouse", true, 1, true]);
    expect(seen("pointerup").slice(0, 2)).toEqual(["mouse", true]);
    expect(sent(el, "pointerup")[0]?.buttons).toBe(0);
    expect(sent(el, "mousedown")[0]?.buttons).toBe(1);
  });

  const at = (el: FakeEl, kind: string, offset: number) => {
    const doc = env.document as unknown as Extra;
    doc.caretPositionFromPoint = () => ({ offsetNode: el, offset });
    try {
      act(el, { kind });
    } finally {
      delete doc.caretPositionFromPoint;
    }
    return range(el);
  };

  test("a tap puts the caret where it is", () => {
    expect(at(field("hello world", 0, 11), "tap", 4)).toEqual([4, 4]);
    const kept = field("hello world", 0, 11);
    kept.addEventListener("mousedown", (event) => event.preventDefault());
    expect(at(kept, "tap", 4)).toEqual([0, 11]);
  });

  test("without the browser's answer, the caret comes from the width of the text", () => {
    const el = new FakeEl("input", env.log, { value: "abcdef", rect: { x: 100, y: 10, width: 60, height: 20 } });
    env.document.body.append(el);
    const doc = env.document as unknown as Extra;
    const real = doc.createElement;
    // Each character is 10 pixels wide, so the middle, at 130, is after three.
    doc.createElement = () => ({ getContext: () => ({ measureText: (text: string) => ({ width: text.length * 10 }) }) });
    try {
      act(el, { kind: "tap" });
    } finally {
      doc.createElement = real;
    }
    expect(range(el)).toEqual([3, 3]);
  });

  test("the border and the scroll of the field count", () => {
    const el = new FakeEl("input", env.log, { value: "abcdefgh", rect: { x: 100, y: 10, width: 60, height: 20 } });
    env.document.body.append(el);
    el.scrollLeft = 28;
    const doc = env.document as unknown as Extra;
    const real = [doc.createElement, globalThis.getComputedStyle] as const;
    doc.createElement = () => ({ getContext: () => ({ measureText: (text: string) => ({ width: text.length * 10 }) }) });
    const view = env.document.defaultView as unknown as Extra;
    const style = view.getComputedStyle as (el: FakeEl) => object;
    view.getComputedStyle = (one: FakeEl) => ({ ...style(one), borderLeftWidth: "7px", paddingLeft: "7px" });
    try {
      act(el, { kind: "tap" });
    } finally {
      doc.createElement = real[0];
      view.getComputedStyle = style;
    }
    // The middle, at 30, less 14 of border and padding, and 28 that scrolled.
    expect(range(el)).toEqual([4, 4]);
  });

  test("the answer for something else is not that of the field", () => {
    const doc = env.document as unknown as Extra;
    const other = add("div");
    const area = field("abc", 0, 0, {}, "textarea");
    doc.caretPositionFromPoint = () => ({ offsetNode: other, offset: 1 });
    try {
      act(area, { kind: "tap" });
      expect(range(area)).toEqual([3, 3]);
      const short = field("ab", 0);
      doc.caretPositionFromPoint = () => ({ offsetNode: short, offset: 9 });
      act(short, { kind: "tap" });
      expect(range(short)).toEqual([2, 2]);
      const number = field("12", 0, 0, { type: "number" });
      doc.caretPositionFromPoint = () => ({ offsetNode: number, offset: 1 });
      act(number, { kind: "tap" });
      expect(range(number)).toEqual([0, 0]);
    } finally {
      delete doc.caretPositionFromPoint;
    }
  });

  test("a field that selects its text on focus keeps it in WebView2, not in WebKit", () => {
    for (const [run, first] of [[inWebView2, [0, 5]], [inWebKit, [3, 3]]] as const) {
      const el = field("hello", 0);
      el.addEventListener("focus", () => { el.selectionStart = 0; el.selectionEnd = 5; });
      expect(run(() => at(el, "tap", 3))).toEqual([...first]);
      // It has the focus now, so the next tap is only a tap.
      expect(run(() => at(el, "tap", 3))).toEqual([3, 3]);
    }
  });

  test("what was selected in a field before is not a selection of the page", () => {
    const el = field("hello", 0, 5);
    expect(inWebView2(() => at(el, "tap", 3))).toEqual([3, 3]);
    // And with the focus, what is selected is the person's.
    const own = field("hello", 0, 5);
    own.focus();
    own.addEventListener("mousedown", (event) => event.preventDefault());
    expect(inWebView2(() => at(own, "tap", 3))).toEqual([0, 5]);
  });

  test("two taps on a field that selects itself leave it all selected in WebView2", () => {
    const el = field("hello world", 0);
    el.addEventListener("focus", () => { el.selectionStart = 0; el.selectionEnd = 11; });
    expect(inWebView2(() => at(el, "doubleTap", 3))).toEqual([0, 11]);
  });

  test("the other button gives a component the pointer too", () => {
    const view = env.document.defaultView as unknown as Extra;
    const real: Record<string, (this: FakeEl, id: number) => unknown> = { setPointerCapture() {}, releasePointerCapture() {}, hasPointerCapture: () => false };
    view.Element = { prototype: real };
    const el = add("div");
    el.addEventListener("pointerdown", () => real.setPointerCapture!.call(el, 1));
    try {
      act(el, { kind: "secondaryTap" });
      expect(sent(el, "lostpointercapture").length).toBe(1);
      // One that lets it go by itself is told when it goes up.
      const kept = add("div");
      kept.addEventListener("pointerdown", () => real.setPointerCapture!.call(kept, 1));
      kept.addEventListener("mousedown", () => real.releasePointerCapture!.call(kept, 1));
      act(kept, { kind: "tap" });
      expect([sent(kept, "gotpointercapture").length, sent(kept, "lostpointercapture").length]).toEqual([0, 0]);
    } finally {
      delete view.Element;
    }
  });

  test("a caret that a person moves sends no select event", () => {
    const el = field("hello", 0);
    let heard = 0;
    el.addEventListener("select", () => heard++);
    const before = (el.listeners.select ?? []).length;
    at(el, "tap", 3);
    expect((el.listeners.select ?? []).length).toBe(before + 1);
    at(el, "tap", 3);
    expect((el.listeners.select ?? []).length).toBe(before + 1);
    // What waits for the event hides one, and only while nothing is selected.
    const hide = el.listeners.select!.at(-1)!;
    let stopped = 0;
    const event = { stopImmediatePropagation: () => stopped++ } as unknown as FakeEvent;
    hide(event);
    expect([stopped, el.listeners.select!.length]).toEqual([1, before]);
    el.selectionEnd = 5;
    hide(event);
    expect(stopped).toBe(1);
    // An e-mail does not say where its caret is.
    const mail = add("input", { type: "email" }, { value: "a@b" });
    press(mail, "ArrowLeft");
    expect((mail.listeners.select ?? []).length).toBe(0);
  });

  describe("in an editor", () => {
    const tap = (kind: string, node: (editor: FakeEl) => unknown, run = inWebKit, selected?: string, data = "alpha beta", startOffset = 6) => {
      const editor = new FakeEl("div", env.log, { isContentEditable: true, attrs: { contenteditable: "" } });
      env.document.body.append(editor);
      const text = editor.append(new FakeEl("span", env.log));
      Object.assign(text, { data });
      const calls: string[] = [];
      let shown = "";
      const view = env.document.defaultView as unknown as Extra;
      const doc = env.document as unknown as Extra;
      view.getSelection = () => ({
        isCollapsed: selected === undefined,
        anchorNode: text,
        collapse: (_: unknown, offset: number) => calls.push(`collapse ${offset}`),
        modify: (...how: string[]) => {
          calls.push(how.join(" "));
          // As on Windows, with the space after the word.
          shown = how[0] === "move" ? "" : how[1] === "forward" ? "beta  " : shown.slice(0, -1);
        },
        toString: () => shown,
      });
      doc.caretRangeFromPoint = () => ({ startContainer: node(text), startOffset });
      try {
        run(() => act(editor, { kind }));
      } finally {
        delete view.getSelection;
        delete doc.caretRangeFromPoint;
      }
      return calls;
    };

    test("a tap puts the caret, and two select the word", () => {
      expect(tap("tap", (text) => text)).toEqual(["collapse 6"]);
      expect(tap("doubleTap", (text) => text).slice(1)).toEqual([
        "collapse 6",
        "move forward character",
        "move backward word",
        "extend forward word",
        "extend backward character",
        "extend backward character",
      ]);
      // At the end of a word, one character more would be in the next.
      expect(tap("doubleTap", (text) => text, inWebKit, undefined, "alpha beta", 5)[2]).toBe("move backward word");
      expect(tap("doubleTap", (text) => text, inWebKit, undefined, "", 0)).toEqual(["collapse 0", "collapse 0"]);
      const outside = add("p");
      expect(tap("tap", () => outside)).toEqual([]);
    });

    test("in a shadow root the point is asked for with the root", () => {
      for (const hasOwn of [false, true]) {
        const host = add("div");
        const editor = new FakeEl("div", env.log, { isContentEditable: true, attrs: { contenteditable: "" } });
        host.appendToShadow(editor);
        const text = editor.append(new FakeEl("span", env.log));
        Object.assign(text, { data: "alpha beta" });
        const calls: string[] = [];
        const selectionOf = (who: string) => () => ({ isCollapsed: true, anchorNode: null, collapse: (node: unknown, offset: number) => calls.push(`${who} ${node === text} ${offset}`) });
        const root = editor.getRootNode() as unknown as Extra;
        const view = env.document.defaultView as unknown as Extra;
        const doc = env.document as unknown as Extra;
        view.getSelection = selectionOf("window");
        if (hasOwn) root.getSelection = selectionOf("root");
        // As in both engines: without the root, only the host is found.
        doc.caretRangeFromPoint = () => ({ startContainer: host, startOffset: 0 });
        doc.caretPositionFromPoint = (_: number, __: number, options?: { shadowRoots?: unknown[] }) =>
          options?.shadowRoots?.[0] === root ? { offsetNode: text, offset: 6 } : { offsetNode: host, offset: 0 };
        try {
          act(editor, { kind: "tap" });
        } finally {
          for (const key of ["caretRangeFromPoint", "caretPositionFromPoint"]) delete doc[key];
          delete view.getSelection;
        }
        expect(calls).toEqual([hasOwn ? "root true 6" : "window true 6"]);
      }
    });

    test("what it selects on focus stays in WebView2", () => {
      expect(tap("tap", (text) => text, inWebView2, "alpha")).toEqual([]);
      expect(tap("tap", (text) => text, inWebView2)).toEqual(["collapse 6"]);
    });
  });

  test("a tap on a paragraph gives the focus to its editor", () => {
    const editor = new FakeEl("div", env.log, { isContentEditable: true, attrs: { contenteditable: "" } });
    env.document.body.append(editor);
    const paragraph = new FakeEl("p", env.log, { isContentEditable: true });
    editor.append(paragraph);
    act(paragraph, { kind: "tap" });
    expect(env.document.activeElement).toBe(editor);
  });

  test("WebKit counts in a text of many lines only after it is written again", () => {
    const tap = (run: typeof inWebKit, tag: string, text: string) => {
      const el = add(tag, {}, { value: text });
      el.selectionStart = el.selectionEnd = text.length;
      const written: string[] = [];
      let value = text;
      Object.defineProperty(el, "value", { get: () => value, set: (next: string) => { written.push(next); value = next; (el as unknown as Extra).scrollTop = 0; } });
      (el as unknown as Extra).scrollTop = 40;
      const doc = env.document as unknown as Extra;
      doc.caretPositionFromPoint = () => ({ offsetNode: el, offset: written.length > 0 ? 8 : 2 });
      try {
        run(() => act(el, { kind: "tap" }));
      } finally {
        delete doc.caretPositionFromPoint;
      }
      expect([value, (el as unknown as Extra).scrollTop, sent(el, "input").length]).toEqual([text, 40, 0]);
      return [el.selectionStart, written.length];
    };
    expect(tap(inWebKit, "textarea", "first\nsecond")).toEqual([8, 2]);
    expect(tap(inWebKit, "textarea", "only one line")).toEqual([2, 0]);
    expect(tap(inWebView2, "textarea", "first\nsecond")).toEqual([2, 0]);
  });

  test("two taps where there is no word select nothing", () => {
    expect(at(field("a  b", 0), "doubleTap", 2)).toEqual([2, 2]);
    expect(at(field("", 0), "doubleTap", 0)).toEqual([0, 0]);
  });

  test("the caret of a field the page went to is left alone", () => {
    const other = field("hello", 1);
    const button = add("button");
    button.addEventListener("focus", () => other.focus());
    const doc = env.document as unknown as Extra;
    doc.caretPositionFromPoint = () => ({ offsetNode: other, offset: 4 });
    try {
      act(button, { kind: "tap" });
    } finally {
      delete doc.caretPositionFromPoint;
    }
    expect(range(other)).toEqual([1, 1]);
  });

  test("two taps select the word", () => {
    for (const [text, offset, word] of [
      ["hello world", 7, "world"],
      ["hello world", 11, "world"],
      ["say it's fine", 5, "it's"],
      ["uma ação só", 5, "ação"],
      ["brave-new", 7, "new"],
      ["say “hello” now", 6, "hello"],
      ["one—two—three", 5, "two"],
      ["cost 12.50 now", 6, "12.50"],
      ["one\ntwo", 3, "one"],
    ] as const) {
      const [from, to] = at(field(text, 0), "doubleTap", offset);
      expect(text.slice(from!, to!)).toBe(word);
    }
    expect(at(field("ab cd", 0, 0, { type: "password" }), "doubleTap", 1)).toEqual([0, 5]);
  });
});
