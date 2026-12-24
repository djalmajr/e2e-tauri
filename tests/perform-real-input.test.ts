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
      ["5", { step: "2", value: "5" }, "ArrowUp", "7"],
    ] as const) {
      const el = numberField(value, attrs as unknown as Record<string, string>);
      press(el, key);
      expect([key, value, el.value]).toEqual([key, value, next]);
      expect(sent(el, "change").length).toBe(next === value ? 0 : 1);
    }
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
    expect(refused.closed()).toBe(0);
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

describe("the pointer", () => {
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
      ["one\ntwo", 3, "one"],
    ] as const) {
      const [from, to] = at(field(text, 0), "doubleTap", offset);
      expect(text.slice(from!, to!)).toBe(word);
    }
    expect(at(field("ab cd", 0, 0, { type: "password" }), "doubleTap", 1)).toEqual([0, 5]);
  });
});
