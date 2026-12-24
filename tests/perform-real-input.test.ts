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
/** With the defaults of WebView2, or of another engine. */
function as<T>(own: { userAgent?: string; platform?: string }, run: () => T): T {
  const real = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { userAgent: "", platform: "", ...own } });
  try {
    return run();
  } finally {
    if (real) Object.defineProperty(globalThis, "navigator", real);
  }
}
const inWebView2 = <T>(run: () => T) => as({ userAgent: "Mozilla/5.0 Chrome/140.0 Safari/537.36 Edg/140.0" }, run);
const inWebKit = <T>(run: () => T) => as({ userAgent: "Mozilla/5.0 AppleWebKit/605.1.15" }, run);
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
      expect(sent(el, "change").length).toBe(next === value ? 0 : 1);
      if (next !== value) expect(sent(el, "input")[0]?.composed).toBe(true);
    }
  });

  test("fill sends events that cross a shadow root", () => {
    const el = field("", 0);
    act(el, { kind: "fill", value: "a" });
    expect([sent(el, "beforeinput")[0]?.composed, sent(el, "input")[0]?.composed]).toEqual([true, true]);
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
    as({ platform: "MacIntel" }, () => act(el, { kind: "secondaryTap" }));
    expect(env.document.activeElement).toBe(before);
    const seen = (type: string) => [sent(el, type)[0]?.button, sent(el, type)[0]?.buttons];
    expect(["pointerdown", "mousedown", "contextmenu", "pointerup", "mouseup"].map(seen)).toEqual([[2, 2], [2, 2], [2, 2], [2, 0], [2, 0]]);
    const late = add("button");
    as({ platform: "Win32" }, () => act(late, { kind: "secondaryTap" }));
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

  test("a caret that a person moves sends no select event", () => {
    const el = field("hello", 0);
    let heard = 0;
    el.addEventListener("select", () => heard++);
    const before = (el.listeners.select ?? []).length;
    at(el, "tap", 3);
    expect((el.listeners.select ?? []).length).toBe(before + 1);
    at(el, "tap", 3);
    expect((el.listeners.select ?? []).length).toBe(before + 1);
    // What waits for the event hides it only while nothing is selected.
    const hide = el.listeners.select!.at(-1)!;
    let stopped = 0;
    const event = { stopImmediatePropagation: () => stopped++ } as unknown as FakeEvent;
    hide(event);
    el.selectionEnd = 5;
    hide(event);
    expect(stopped).toBe(1);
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
