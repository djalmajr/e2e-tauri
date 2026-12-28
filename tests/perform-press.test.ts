import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  parsePressKey,
  performScript,
  SCROLL_HEARD_SOURCE,
} from "../src/perform.ts";
import type { SemanticNode } from "e2e/engine";
import { READER_SOURCE, readerScript, type ReaderPayload } from "../src/reader.ts";
import {
  FakeEl,
  FakeEvent,
  FOCUS_EVENTS,
  attachFrameDocument,
  evalInFakeDom,
  installFakeDom,
  makeFakeFrameDocument,
  type FakeDomEnv,
} from "./fake-dom.ts";
import { tauri } from "../src/index.ts";

/**
 * Executes the shipped in-page perform/reader sources against the fake
 * DOM. They cover press defaults, click order, secure fields, synthetic
 * defaults on non-text inputs/summary/Shift/arrows, tab order under
 * hidden ancestors and verified focus: making an
 * emulated key a no-op, restoring the old click order, or reporting
 * `states.empty` on a password field each fail here.
 */

/** Nothing was done: the engine asks again until its time is over. */
const DISABLED = { ok: true, unreachable: "is disabled" };
const OWNER_DISABLED = { ok: true, unreachable: "gets its keys from an element that is disabled" };

let env: FakeDomEnv;

beforeEach(() => {
  env = installFakeDom();
});

afterEach(() => {
  env.restore();
});

function pressOn(el: FakeEl, key: string): Record<string, unknown> {
  return evalInFakeDom<Record<string, unknown>>(
    performScript({
      refId: "n1",
      action: { kind: "press", key } as never,
      parsedKey: parsePressKey(key),
    }),
  );
}

function swipeDown(refId: string): Record<string, unknown> {
  return evalInFakeDom<Record<string, unknown>>(
    performScript({ refId, action: { kind: "swipe", direction: "down" } as never }),
  );
}

function keyboardPress(key: string): Record<string, unknown> {
  return evalInFakeDom<Record<string, unknown>>(
    performScript({
      refId: "root",
      action: { kind: "keyboard-press" } as never,
      parsedKey: parsePressKey(key),
    }),
  );
}

function textInput(value: string, caret: number): FakeEl {
  const el = new FakeEl("input", env.log, {
    attrs: { type: "text" },
    value,
  }).stamp("n1");
  el.selectionStart = caret;
  el.selectionEnd = caret;
  env.document.body.append(el);
  return el;
}

describe("press defaults (executed in-page source)", () => {
  test("Enter on a button activates it (click), between keydown and keyup", () => {
    const btn = new FakeEl("button", env.log).stamp("n1");
    env.document.body.append(btn);
    expect(pressOn(btn, "Enter")).toEqual({ ok: true });
    expect(btn.clickCount).toBe(1);
    const down = env.log.indexOf("BUTTON:keydown:Enter");
    const click = env.log.indexOf("BUTTON:click");
    const up = env.log.indexOf("BUTTON:keyup:Enter");
    expect(down).toBeGreaterThanOrEqual(0);
    expect(click).toBeGreaterThan(down);
    expect(up).toBeGreaterThan(click);
  });

  test("Enter on a link activates it", () => {
    const link = new FakeEl("a", env.log, {
      attrs: { href: "http://example.invalid/" },
    }).stamp("n1");
    env.document.body.append(link);
    expect(pressOn(link, "Enter")).toEqual({ ok: true });
    expect(link.clickCount).toBe(1);
  });

  test("Space on a checkbox toggles it, click after keyup (native order)", () => {
    const box = new FakeEl("input", env.log, {
      attrs: { type: "checkbox" },
    }).stamp("n1");
    env.document.body.append(box);
    expect(pressOn(box, "Space")).toEqual({ ok: true });
    expect(box.checked).toBe(true);
    expect(box.clickCount).toBe(1);
    expect(env.log.indexOf("INPUT:click")).toBeGreaterThan(
      env.log.indexOf("INPUT:keyup: "),
    );
  });

  test("Enter in a single-line form input calls requestSubmit()", () => {
    const form = new FakeEl("form", env.log);
    const input = new FakeEl("input", env.log, {
      attrs: { type: "text" },
      value: "q",
    }).stamp("n1");
    form.append(input);
    env.document.body.append(form);
    expect(pressOn(input, "Enter")).toEqual({ ok: true });
    expect(form.submitCount).toBe(1);
  });

  test("Enter in a textarea inserts a newline", () => {
    const ta = new FakeEl("textarea", env.log, { value: "ab" }).stamp("n1");
    ta.selectionStart = 2;
    ta.selectionEnd = 2;
    env.document.body.append(ta);
    expect(pressOn(ta, "Enter")).toEqual({ ok: true });
    expect(ta.value).toBe("ab\n");
  });

  test("Tab goes to the next field of a form with one named children", () => {
    const form = env.document.body.append(new FakeEl("form", env.log));
    const adults = form.append(new FakeEl("input", env.log)).stamp("n1");
    const children = form.append(new FakeEl("input", env.log));
    env.document.body.append(new FakeEl("button", env.log));
    Object.defineProperty(form, "children", { value: children });
    expect(pressOn(adults, "Tab")).toEqual({ ok: true });
    expect(env.document.activeElement).toBe(children);
  });

  test("Tab and Shift+Tab move focus in tab order", () => {
    const first = new FakeEl("button", env.log).stamp("n1");
    const second = new FakeEl("input", env.log, {
      attrs: { type: "text" },
    }).stamp("n2");
    env.document.body.append(first);
    env.document.body.append(second);
    expect(pressOn(first, "Tab")).toEqual({ ok: true });
    expect(env.document.activeElement).toBe(second);
    second.focus();
    expect(keyboardPress("Shift+Tab")).toEqual({ ok: true });
    expect(env.document.activeElement).toBe(first);
  });

  test("Backspace/Delete edit a text input at the caret", () => {
    const input = textInput("abc", 3);
    expect(pressOn(input, "Backspace")).toEqual({ ok: true });
    expect(input.value).toBe("ab");
    expect(input.selectionStart).toBe(2);
    expect(pressOn(input, "Delete")).toEqual({ ok: true });
    expect(input.value).toBe("ab");
    input.selectionStart = 0;
    input.selectionEnd = 0;
    expect(pressOn(input, "Delete")).toEqual({ ok: true });
    expect(input.value).toBe("b");
    expect(
      input.dispatched.some((e) => e.type === "input"),
    ).toBe(true);
  });

  test("ArrowLeft/Home/End move the caret in a text input", () => {
    const input = textInput("abcd", 2);
    expect(pressOn(input, "ArrowLeft")).toEqual({ ok: true });
    expect(input.selectionStart).toBe(1);
    expect(pressOn(input, "End")).toEqual({ ok: true });
    expect(input.selectionStart).toBe(4);
    expect(pressOn(input, "Home")).toEqual({ ok: true });
    expect(input.selectionStart).toBe(0);
  });

  test("Control+a selects all text in a text input", () => {
    const input = textInput("abcd", 2);
    expect(pressOn(input, "Control+a")).toEqual({ ok: true });
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(4);
  });

  test("a character inserts at the caret through beforeinput/input", () => {
    const input = textInput("ab", 1);
    expect(pressOn(input, "x")).toEqual({ ok: true });
    expect(input.value).toBe("axb");
    expect(input.dispatched.map((e) => e.type)).toContain("beforeinput");
    expect(input.dispatched.map((e) => e.type)).toContain("input");
  });

  test("keyboard.press Backspace edits the focused input", () => {
    const input = textInput("abc", 3);
    input.focus();
    expect(keyboardPress("Backspace")).toEqual({ ok: true });
    expect(input.value).toBe("ab");
  });

  test("arrows adjust a range input value and fire input+change", () => {
    const range = new FakeEl("input", env.log, {
      attrs: { type: "range", min: "0", max: "10" },
      value: "5",
    }).stamp("n1");
    env.document.body.append(range);
    expect(pressOn(range, "ArrowRight")).toEqual({ ok: true });
    expect(range.value).toBe("6");
    expect(range.dispatched.map((e) => e.type)).toContain("change");
  });

  test("character insertion on contenteditable goes through execCommand insertText", () => {
    const editor = new FakeEl("div", env.log, {
      isContentEditable: true,
      tabIndex: 0,
    }).stamp("n1");
    env.document.body.append(editor);
    expect(pressOn(editor, "x")).toEqual({ ok: true });
    expect(env.document.execCommandCalls).toEqual([
      { command: "insertText", value: "x" },
    ]);
  });

  test("contenteditable insertion refusal deletes nothing and is reported (press)", () => {
    // A hand-rolled fallback once deleted the live selection (whole editor lines
    // when it spanned them) and the press still announced an input
    // event over a change the editor never took.
    const editor = new FakeEl("div", env.log, {
      isContentEditable: true,
      tabIndex: 0,
    }).stamp("n1");
    editor.appendText("first line");
    env.document.body.append(editor);
    const range = {
      deleteContentsCalls: 0,
      insertNodeCalls: 0,
      deleteContents() {
        this.deleteContentsCalls++;
      },
      insertNode() {
        this.insertNodeCalls++;
      },
      setStartAfter() {},
      collapse() {},
    };
    env.document.fakeSelection = {
      rangeCount: 1,
      getRangeAt: () => range,
      removeAllRanges() {},
      addRange() {},
    };
    env.document.execCommandResult = false;
    const result = pressOn(editor, "x");
    expect(result.__e2eError).toBe("UNSUPPORTED_CAPABILITY");
    expect(range.deleteContentsCalls).toBe(0);
    expect(range.insertNodeCalls).toBe(0);
    expect(editor.dispatched.map((e) => e.type)).not.toContain("input");
    expect(editor.textContent).toBe("first line");
  });

  test("keyboard.type into a refusing contenteditable fails instead of faking success", () => {
    const editor = new FakeEl("div", env.log, {
      isContentEditable: true,
      tabIndex: 0,
    }).stamp("n1");
    env.document.body.append(editor);
    editor.focus();
    env.document.execCommandResult = false;
    const result = evalInFakeDom<Record<string, unknown>>(
      performScript({
        refId: "root",
        action: { kind: "keyboard-type", text: "x", replace: false } as never,
      }),
    );
    expect(result.__e2eError).toBe("UNSUPPORTED_CAPABILITY");
    expect(editor.dispatched.map((e) => e.type)).not.toContain("input");
  });

  test("keyboard.type into an accepting contenteditable inserts and announces once per char", async () => {
    const editor = new FakeEl("div", env.log, {
      isContentEditable: true,
      tabIndex: 0,
    }).stamp("n1");
    env.document.body.append(editor);
    editor.focus();
    const result = await evalInFakeDom<Record<string, unknown>>(
      performScript({
        refId: "root",
        action: { kind: "keyboard-type", text: "xy", replace: false } as never,
      }),
    );
    expect(result).toEqual({ ok: true });
    expect(env.document.execCommandCalls).toEqual([
      { command: "insertText", value: "x" },
      { command: "insertText", value: "y" },
    ]);
    expect(
      editor.dispatched.filter((e) => e.type === "input"),
    ).toHaveLength(2);
  });

  test("fill on a refusing contenteditable fails before typing instead of wiping by hand", () => {
    const editor = new FakeEl("div", env.log, {
      isContentEditable: true,
      tabIndex: 0,
    }).stamp("n1");
    editor.appendText("first line");
    env.document.body.append(editor);
    env.document.execCommandResult = false;
    const result = evalInFakeDom<Record<string, unknown>>(
      performScript({
        refId: "n1",
        action: { kind: "fill", value: "replacement" } as never,
      }),
    );
    expect(result.__e2eError).toBe("UNSUPPORTED_CAPABILITY");
    expect(editor.textContent).toBe("first line");
    expect(editor.dispatched.map((e) => e.type)).not.toContain("input");
  });

  test("clear on a refusing contenteditable fails, announces no input, and preserves the text", () => {
    // The `clear` caller must honour clearValue's refusal the same
    // way fill does: ignoring the result would announce an `input`
    // over a delete the editor never took and report success.
    // Preserving the text also kills a restored `textContent = ''`
    // wipe inside clearValue, which the fake DOM now models.
    const editor = new FakeEl("div", env.log, {
      isContentEditable: true,
      tabIndex: 0,
    }).stamp("n1");
    editor.appendText("first line");
    env.document.body.append(editor);
    env.document.execCommandResult = false;
    const result = evalInFakeDom<Record<string, unknown>>(
      performScript({
        refId: "n1",
        action: { kind: "clear" } as never,
      }),
    );
    expect(result.__e2eError).toBe("UNSUPPORTED_CAPABILITY");
    expect(String(result.message)).toContain("clear");
    expect(editor.dispatched.map((e) => e.type)).not.toContain("input");
    expect(editor.textContent).toBe("first line");
  });

  test("navigation/deletion keys on contenteditable are refused before any dispatch", () => {
    const editor = new FakeEl("div", env.log, {
      isContentEditable: true,
      tabIndex: 0,
    }).stamp("n1");
    env.document.body.append(editor);
    for (const key of ["ArrowLeft", "Backspace", "Delete", "Home", "Tab", "Enter"]) {
      const before = editor.dispatched.length;
      const result = pressOn(editor, key);
      expect(result.__e2eError).toBe("UNSUPPORTED_CAPABILITY");
      expect(String(result.message)).toContain(key === "Enter" ? "Enter" : key);
      expect(editor.dispatched.length).toBe(before);
    }
  });

  test("PageDown on a text input is refused, not a silent no-op", () => {
    const input = textInput("abc", 3);
    const result = pressOn(input, "PageDown");
    expect(result.__e2eError).toBe("UNSUPPORTED_CAPABILITY");
    expect(input.dispatched).toHaveLength(0);
    expect(input.value).toBe("abc");
  });

  test("Space on a non-button generic element is refused (scroll default)", () => {
    const div = new FakeEl("div", env.log, { tabIndex: 0 }).stamp("n1");
    env.document.body.append(div);
    const result = pressOn(div, "Space");
    expect(result.__e2eError).toBe("UNSUPPORTED_CAPABILITY");
    expect(div.clickCount).toBe(0);
  });

  test("an unclaimed Ctrl combination is refused after dispatch, value unchanged", () => {
    const input = textInput("abc", 3);
    const result = pressOn(input, "Control+z");
    expect(result.__e2eError).toBe("UNSUPPORTED_CAPABILITY");
    expect(String(result.message)).toContain("not claimed");
    // The keydown reached handlers, but nothing was inserted and no
    // keyup followed a refusal.
    expect(input.dispatched.map((e) => e.type)).toEqual(["keydown"]);
    expect(input.value).toBe("abc");
  });
});

describe("Ctrl/Cmd shortcut combos: claimed dispatch only", () => {
  test("claimed Control+Shift+f dispatches keydown/keyup with modifiers and inserts nothing", () => {
    const input = textInput("abc", 3);
    input.handlers = { keydown: (e) => e.preventDefault() };
    expect(pressOn(input, "Control+Shift+f")).toEqual({ ok: true });
    expect(input.value).toBe("abc");
    expect(input.dispatched.map((e) => e.type)).toEqual([
      "keydown",
      "keyup",
    ]);
    const down = input.dispatched[0]!;
    expect(down.key).toBe("F");
    expect(down.ctrlKey).toBe(true);
    expect(down.shiftKey).toBe(true);
    expect(down.altKey).toBe(false);
  });

  test("claimed Control+f on a contenteditable dispatches instead of refusing the editor", () => {
    const editor = new FakeEl("div", env.log, {
      isContentEditable: true,
      tabIndex: 0,
    }).stamp("n1");
    env.document.body.append(editor);
    editor.handlers = { keydown: (e) => e.preventDefault() };
    expect(pressOn(editor, "Control+f")).toEqual({ ok: true });
    expect(editor.dispatched.map((e) => e.type)).toEqual([
      "keydown",
      "keyup",
    ]);
    expect(editor.dispatched[0]!.key).toBe("f");
    expect(editor.dispatched[0]!.ctrlKey).toBe(true);
  });

  test("claimed Control+Tab on a button dispatches the named key", () => {
    const btn = new FakeEl("button", env.log).stamp("n1");
    env.document.body.append(btn);
    btn.handlers = { keydown: (e) => e.preventDefault() };
    expect(pressOn(btn, "Control+Tab")).toEqual({ ok: true });
    expect(btn.dispatched.map((e) => e.type)).toEqual(["keydown", "keyup"]);
    expect(btn.dispatched[0]!.key).toBe("Tab");
    expect(btn.clickCount).toBe(0);
  });

  test("Alt combinations stay refused before dispatch", () => {
    const input = textInput("abc", 3);
    input.handlers = { keydown: (e) => e.preventDefault() };
    const result = pressOn(input, "Alt+f");
    expect(result.__e2eError).toBe("UNSUPPORTED_CAPABILITY");
    expect(input.dispatched).toHaveLength(0);
    expect(input.value).toBe("abc");
  });

  test("Control+Shift+1 is refused before dispatch (layout-dependent shifted form)", () => {
    const input = textInput("abc", 3);
    input.handlers = { keydown: (e) => e.preventDefault() };
    const result = pressOn(input, "Control+Shift+1");
    expect(result.__e2eError).toBe("UNSUPPORTED_CAPABILITY");
    expect(input.dispatched).toHaveLength(0);
    expect(input.value).toBe("abc");
  });
});

function focusOn(): Record<string, unknown> {
  return evalInFakeDom<Record<string, unknown>>(
    performScript({ refId: "n1", action: { kind: "focus" } }),
  );
}

describe("non-text-like inputs refuse keys they cannot honor", () => {
  function typedInput(type: string, value: string): FakeEl {
    const el = new FakeEl("input", env.log, {
      attrs: { type },
      value,
    }).stamp("n1");
    env.document.body.append(el);
    return el;
  }

  test("a character on a number input is refused before any dispatch, value unchanged", () => {
    const input = typedInput("number", "12");
    const result = pressOn(input, "5");
    expect(result.__e2eError).toBe("UNSUPPORTED_CAPABILITY");
    expect(input.value).toBe("12");
    expect(input.dispatched).toHaveLength(0);
  });

  test("Backspace/Delete on a number input are refused, value unchanged", () => {
    const input = typedInput("number", "12");
    for (const key of ["Backspace", "Delete"]) {
      const result = pressOn(input, key);
      expect(result.__e2eError).toBe("UNSUPPORTED_CAPABILITY");
      expect(input.value).toBe("12");
    }
    expect(input.dispatched).toHaveLength(0);
  });

  test("Enter on a number input outside a form is refused", () => {
    const input = typedInput("number", "12");
    const result = pressOn(input, "Enter");
    expect(result.__e2eError).toBe("UNSUPPORTED_CAPABILITY");
    expect(input.dispatched).toHaveLength(0);
  });

  test("Enter on a number input inside a form calls requestSubmit()", () => {
    const form = new FakeEl("form", env.log);
    const input = new FakeEl("input", env.log, {
      attrs: { type: "number" },
      value: "12",
    }).stamp("n1");
    form.append(input);
    env.document.body.append(form);
    expect(pressOn(input, "Enter")).toEqual({ ok: true });
    expect(form.submitCount).toBe(1);
  });

  test("characters on date/time/month/week/color/range/file inputs are refused", () => {
    for (const type of ["date", "time", "datetime-local", "month", "week", "color", "range", "file"]) {
      const input = typedInput(type, type === "color" ? "#000000" : "5");
      const result = pressOn(input, "5");
      expect(result.__e2eError).toBe("UNSUPPORTED_CAPABILITY");
      expect(input.dispatched).toHaveLength(0);
    }
  });

  test("arrows on a date input are refused (segment adjustment is not emulated)", () => {
    const input = typedInput("date", "2026-12-15");
    const result = pressOn(input, "ArrowUp");
    expect(result.__e2eError).toBe("UNSUPPORTED_CAPABILITY");
    expect(input.dispatched).toHaveLength(0);
    expect(input.value).toBe("2026-12-15");
  });

  test("selection keys on a <select> are refused", () => {
    const select = new FakeEl("select", env.log).stamp("n1");
    env.document.body.append(select);
    for (const key of ["a", "Enter", "Space", "ArrowDown", "Home"]) {
      const result = pressOn(select, key);
      expect(result.__e2eError).toBe("UNSUPPORTED_CAPABILITY");
    }
    expect(select.dispatched).toHaveLength(0);
  });

  test("arrows on a radio input are refused (group navigation is not emulated)", () => {
    const radio = typedInput("radio", "on");
    const result = pressOn(radio, "ArrowDown");
    expect(result.__e2eError).toBe("UNSUPPORTED_CAPABILITY");
    expect(radio.dispatched).toHaveLength(0);
  });
});

describe("summary activation, Shift+char, arrow scrolling", () => {
  test("Enter on <summary> activates it (click)", () => {
    const summary = new FakeEl("summary", env.log).stamp("n1");
    env.document.body.append(summary);
    expect(pressOn(summary, "Enter")).toEqual({ ok: true });
    expect(summary.clickCount).toBe(1);
  });

  test("Space on <summary> activates it after keyup", () => {
    const summary = new FakeEl("summary", env.log).stamp("n1");
    env.document.body.append(summary);
    expect(pressOn(summary, "Space")).toEqual({ ok: true });
    expect(summary.clickCount).toBe(1);
    expect(env.log.indexOf("SUMMARY:click")).toBeGreaterThan(
      env.log.indexOf("SUMMARY:keyup: "),
    );
  });

  test("Shift+a inserts the uppercase form and dispatches key 'A'", () => {
    const input = textInput("ab", 2);
    expect(pressOn(input, "Shift+a")).toEqual({ ok: true });
    expect(input.value).toBe("abA");
    expect(input.dispatched.find((e) => e.type === "keydown")?.key).toBe("A");
  });

  test("Shift+1 is refused before dispatch (shifted form is layout-dependent)", () => {
    const input = textInput("ab", 2);
    const result = pressOn(input, "Shift+1");
    expect(result.__e2eError).toBe("UNSUPPORTED_CAPABILITY");
    expect(input.value).toBe("ab");
    expect(input.dispatched).toHaveLength(0);
  });

  test("ArrowDown/Home/End on a button scroll the nearest container by a line / to start / to end", () => {
    const wrap = new FakeEl("div", env.log, {
      overflow: "auto",
      scrollHeight: 400,
      clientHeight: 100,
    });
    const btn = new FakeEl("button", env.log).stamp("n1");
    wrap.append(btn);
    env.document.body.append(wrap);
    expect(pressOn(btn, "ArrowDown")).toEqual({ ok: true });
    expect(wrap.scrollTop).toBe(40);
    expect(pressOn(btn, "ArrowUp")).toEqual({ ok: true });
    expect(wrap.scrollTop).toBe(0);
    wrap.scrollTop = 80;
    expect(pressOn(btn, "End")).toEqual({ ok: true });
    expect(wrap.scrollTop).toBe(300);
    expect(pressOn(btn, "Home")).toEqual({ ok: true });
    expect(wrap.scrollTop).toBe(0);
  });

  test("arrow scrolling is skipped when a keydown handler calls preventDefault()", () => {
    const wrap = new FakeEl("div", env.log, {
      overflow: "auto",
      scrollHeight: 400,
      clientHeight: 100,
    });
    const btn = new FakeEl("button", env.log).stamp("n1");
    btn.handlers = { keydown: (e) => e.preventDefault() };
    wrap.append(btn);
    env.document.body.append(wrap);
    expect(pressOn(btn, "ArrowDown")).toEqual({ ok: true });
    expect(wrap.scrollTop).toBe(0);
    expect(btn.dispatched.map((e) => e.type)).toContain("keydown");
  });

  // Mutations captured: taking the first element whose content overflows.
  for (const [action, run] of [
    ["ArrowDown", (el: FakeEl) => pressOn(el, "ArrowDown")],
    ["swipe", () => swipeDown("n1")],
  ] as const) {
    const tall = { scrollHeight: 400, clientHeight: 100, clientWidth: 100 };

    test(`${action} passes over what only overflows, or hides it`, () => {
      const outer = new FakeEl("div", env.log, { ...tall, overflow: "auto" });
      const clipped = outer.append(new FakeEl("div", env.log, { ...tall, overflow: "hidden" }));
      const inner = clipped.append(new FakeEl("div", env.log, tall));
      const btn = inner.append(new FakeEl("button", env.log)).stamp("n1");
      env.document.body.append(outer);
      expect(run(btn)).toEqual({ ok: true });
      expect(outer.scrollTop).toBeGreaterThan(0);
      expect([clipped.scrollTop, inner.scrollTop]).toEqual([0, 0]);
    });

    // [overflow of <html>, overflow of <body>, what scrolls]
    for (const [html, body, scrolls] of [
      ["visible", "visible", "page"],
      ["visible", "auto", "page"],
      ["visible", "hidden", "nothing"],
      ["hidden", "visible", "nothing"],
      ["hidden", "auto", "body"],
      ["scroll", "hidden", "page"],
      ["clip", "visible", "nothing"],
    ] as const) {
      test(`${action} with <html> ${html} and <body> ${body} scrolls ${scrolls}`, () => {
        Object.assign(env.document.documentElement, tall, { overflow: html });
        Object.assign(env.document.body, tall, { overflow: body });
        const btn = env.document.body.append(new FakeEl("button", env.log)).stamp("n1");
        expect(run(btn)).toEqual({ ok: true });
        expect([
          env.document.documentElement.scrollTop > 0,
          env.document.body.scrollTop > 0,
        ]).toEqual([scrolls === "page", scrolls === "body"]);
      });
    }
  }

  test("only the overflow of the direction counts", () => {
    const size = { scrollHeight: 900, clientHeight: 100, scrollWidth: 900, clientWidth: 100 };
    const outer = new FakeEl("div", env.log, { ...size, overflow: "auto hidden" });
    const inner = outer.append(new FakeEl("div", env.log, { ...size, overflow: "hidden auto" }));
    const btn = inner.append(new FakeEl("button", env.log)).stamp("n1");
    env.document.body.append(outer);
    pressOn(btn, "ArrowRight");
    pressOn(btn, "ArrowDown");
    expect([outer.scrollLeft, outer.scrollTop]).toEqual([40, 0]);
    expect([inner.scrollLeft, inner.scrollTop]).toEqual([0, 40]);
  });

  test("an arrow inside a shadow root scrolls the area around its host", () => {
    const area = new FakeEl("div", env.log, {
      scrollHeight: 900,
      clientHeight: 100,
      overflow: "auto",
    });
    const host = area.append(new FakeEl("div", env.log));
    const btn = host.appendToShadow(new FakeEl("button", env.log)).stamp("n1");
    env.document.body.append(area);
    pressOn(btn, "ArrowDown");
    expect(area.scrollTop).toBe(40);
  });

  test("swipe on the screen scrolls the largest area that can scroll", () => {
    const size = { scrollHeight: 900, clientHeight: 300 };
    const small = new FakeEl("div", env.log, { ...size, clientWidth: 100, overflow: "auto" });
    const large = new FakeEl("div", env.log, { ...size, clientWidth: 200, overflow: "scroll" });
    const larger = new FakeEl("div", env.log, { ...size, clientWidth: 300 });
    for (const el of [small, large, larger]) env.document.body.append(el);
    swipeDown("root");
    expect([small, large, larger].map((el) => el.scrollTop)).toEqual([0, 400, 0]);
  });

  test("ArrowDown with nothing scrollable is ok (no default exists)", () => {
    const btn = new FakeEl("button", env.log).stamp("n1");
    env.document.body.append(btn);
    expect(pressOn(btn, "ArrowDown")).toEqual({ ok: true });
  });
});

describe("tab order excludes hidden subtrees; focus is verified", () => {
  function tabScene(wrap: FakeEl): { first: FakeEl; third: FakeEl } {
    const first = new FakeEl("button", env.log).stamp("n1");
    const hiddenBtn = new FakeEl("button", env.log);
    wrap.append(hiddenBtn);
    const third = new FakeEl("button", env.log);
    env.document.body.append(first);
    env.document.body.append(wrap);
    env.document.body.append(third);
    return { first, third };
  }

  test("Tab skips a button under a hidden ancestor (checkVisibility path)", () => {
    const { first, third } = tabScene(
      new FakeEl("div", env.log, { hidden: true }),
    );
    expect(pressOn(first, "Tab")).toEqual({ ok: true });
    expect(env.document.activeElement).toBe(third);
  });

  test("Tab skips a button under a display:none ancestor", () => {
    const { first, third } = tabScene(
      new FakeEl("div", env.log, { display: "none" }),
    );
    expect(pressOn(first, "Tab")).toEqual({ ok: true });
    expect(env.document.activeElement).toBe(third);
  });

  test("Tab skips a button under a visibility:hidden ancestor, but not a visible one in it", () => {
    const wrap = new FakeEl("div", env.log, { visibility: "hidden" });
    const { first, third } = tabScene(wrap);
    expect(pressOn(first, "Tab")).toEqual({ ok: true });
    expect(env.document.activeElement).toBe(third);

    const seen = wrap.append(new FakeEl("button", env.log, { visibility: "visible" }));
    expect(pressOn(first, "Tab")).toEqual({ ok: true });
    expect(env.document.activeElement).toBe(seen);
  });

  test("Tab skips a hidden button however deep it is", () => {
    let wrap = new FakeEl("div", env.log);
    const top = new FakeEl("div", env.log, { display: "none" });
    top.append(wrap);
    for (let depth = 0; depth < 600; depth++) wrap = wrap.append(new FakeEl("div", env.log));
    const first = new FakeEl("button", env.log).stamp("n1");
    const third = new FakeEl("button", env.log);
    const deep = wrap.append(new FakeEl("button", env.log));
    (deep as unknown as { checkVisibility: undefined }).checkVisibility = undefined;
    for (const el of [first, top, third]) env.document.body.append(el);
    expect(pressOn(first, "Tab")).toEqual({ ok: true });
    expect(env.document.activeElement).toBe(third);
  });

  test("Tab skips a button under an inert ancestor", () => {
    const { first, third } = tabScene(
      new FakeEl("div", env.log, { inert: true }),
    );
    expect(pressOn(first, "Tab")).toEqual({ ok: true });
    expect(env.document.activeElement).toBe(third);
  });

  test("Tab skips a hidden subtree via the ancestor walk when checkVisibility is unavailable", () => {
    const wrap = new FakeEl("div", env.log, { hidden: true });
    const { first, third } = tabScene(wrap);
    const hiddenBtn = wrap.children[0] as FakeEl;
    (hiddenBtn as unknown as Record<string, unknown>).checkVisibility =
      undefined;
    expect(pressOn(first, "Tab")).toEqual({ ok: true });
    expect(env.document.activeElement).toBe(third);
  });

  test("Tab with only a hidden successor is refused", () => {
    const first = new FakeEl("button", env.log).stamp("n1");
    const wrap = new FakeEl("div", env.log, { hidden: true });
    wrap.append(new FakeEl("button", env.log));
    env.document.body.append(first);
    env.document.body.append(wrap);
    const result = pressOn(first, "Tab");
    expect(result.__e2eError).toBe("UNSUPPORTED_CAPABILITY");
  });

  test("Tab returns NOT_ACTIONABLE when focus does not land on the target", () => {
    const first = new FakeEl("button", env.log).stamp("n1");
    const second = new FakeEl("button", env.log);
    (second as unknown as { focus: () => void }).focus = () => {};
    env.document.body.append(first);
    env.document.body.append(second);
    const result = pressOn(first, "Tab");
    expect(result.__e2eError).toBe("NOT_ACTIONABLE");
    expect(env.document.activeElement).not.toBe(second);
  });

  test("focus on a plain div without tabindex returns NOT_ACTIONABLE", () => {
    const div = new FakeEl("div", env.log).stamp("n1");
    env.document.body.append(div);
    const result = focusOn();
    expect(result.__e2eError).toBe("NOT_ACTIONABLE");
    expect(env.document.activeElement).not.toBe(div);
  });

  test("focus on a button lands and returns ok", () => {
    const btn = new FakeEl("button", env.log).stamp("n1");
    env.document.body.append(btn);
    expect(focusOn()).toEqual({ ok: true });
    expect(env.document.activeElement).toBe(btn);
  });
});

describe("tap event order (executed in-page source)", () => {
  test("tap moves the pointer onto the target, then fires pointerdown → mousedown → pointerup → mouseup → click", () => {
    const btn = new FakeEl("button", env.log).stamp("n1");
    env.document.body.append(btn);
    const result = evalInFakeDom<Record<string, unknown>>(
      performScript({ refId: "n1", action: { kind: "tap" } }),
    );
    expect(result).toEqual({ ok: true });
    expect(env.log).toEqual([
      "BUTTON:pointerover",
      "HTML:pointerenter",
      "BODY:pointerenter",
      "BUTTON:pointerenter",
      "BUTTON:mouseover",
      "HTML:mouseenter",
      "BODY:mouseenter",
      "BUTTON:mouseenter",
      "BUTTON:pointermove",
      "BUTTON:mousemove",
      "BUTTON:pointerdown",
      "BUTTON:mousedown",
      "BUTTON:pointerup",
      "BUTTON:mouseup",
      "BUTTON:click",
    ]);
  });
});

describe("pointer position (executed in-page source)", () => {
  function act(kind: string, el: FakeEl): Array<[string, number, number]> {
    env.document.body.append(el.stamp("n1"));
    const result = evalInFakeDom<Record<string, unknown>>(
      performScript({ refId: "n1", action: { kind } as never }),
    );
    expect(result).toEqual({ ok: true });
    return el.dispatched.map((e) => [e.type, e.clientX, e.clientY]);
  }
  const button = (rect: { x: number; y: number; width: number; height: number }) =>
    new FakeEl("button", env.log, { rect });

  // Mutation captured: any event of the sequence without its position.
  test("tap: every event is at the middle of the element", () => {
    const events = act("tap", button({ x: 100, y: 40, width: 60, height: 20 }));
    expect(events.map(([type]) => type)).toContain("click");
    expect(events.length).toBe(11);
    for (const event of events) expect(event.slice(1)).toEqual([130, 50]);
  });

  test("tap: the elements the pointer enters and leaves get the new position", () => {
    const first = button({ x: 0, y: 0, width: 10, height: 10 });
    act("tap", first);
    first.stamp("old");
    act("tap", button({ x: 100, y: 40, width: 60, height: 20 }));
    const left = first.dispatched.filter((e) => /out|leave/.test(e.type));
    expect(left.map((e) => [e.type, e.clientX, e.clientY])).toEqual([
      ["pointerout", 130, 50],
      ["pointerleave", 130, 50],
      ["mouseout", 130, 50],
      ["mouseleave", 130, 50],
    ]);
  });

  test("hover, doubleTap and secondaryTap carry it too", () => {
    const rect = { x: 100, y: 40, width: 60, height: 20 };
    for (const [kind, last] of [
      ["hover", "mousemove"],
      ["doubleTap", "dblclick"],
      ["secondaryTap", /^Win/.test(navigator.platform) ? "contextmenu" : "mouseup"],
    ] as const) {
      const events = act(kind, button(rect));
      expect(events.at(-1)).toEqual([last, 130, 50]);
      for (const event of events) expect(event.slice(1)).toEqual([130, 50]);
      env.document.body.children.length = 0;
    }
  });

  // Mutation captured: the middle of the whole element, which no pointer reaches.
  test("an element partly off the screen is touched where it shows", () => {
    // The fake window is 800 wide and 600 high.
    const events = act("tap", button({ x: -100, y: 500, width: 200, height: 1000 }));
    expect(events.at(-1)).toEqual(["click", 50, 550]);
  });

  test("an element all off the screen keeps its own position", () => {
    const events = act("tap", button({ x: 100, y: 2000, width: 60, height: 20 }));
    expect(events.at(-1)).toEqual(["click", 130, 2010]);
  });

  // Mutation captured: the middle of the box around both lines, outside the link.
  test("a link broken over two lines is touched on its first visible part", () => {
    const link = button({ x: 0, y: 10, width: 300, height: 40 });
    link.clientRects = [
      { x: 200, y: -30, width: 100, height: 20 },
      { x: 0, y: 10, width: 0, height: 20 },
      { x: 200, y: 10, width: 100, height: 20 },
      { x: 0, y: 30, width: 50, height: 20 },
    ];
    expect(act("tap", link).at(-1)).toEqual(["click", 250, 20]);
  });

  // Mutations captured: an action that acts before the page heard of the scroll,
  // or never scrolls; a slow scroll; one that reports a scroll without any.
  for (const kind of ["tap", "doubleTap", "secondaryTap", "hover"]) {
    test(`${kind}: scrolls to an element outside the window, then acts where it is`, () => {
      const rect = { x: 100, y: 3_000, width: 60, height: 20 };
      const btn = button(rect);
      btn.onScrollIntoView = () => {
        rect.y = 580;
      };
      env.document.body.append(btn.stamp("n1"));
      const run = () =>
        evalInFakeDom<unknown>(performScript({ refId: "n1", action: { kind } as never }));
      const heard = () => evalInFakeDom<unknown>(SCROLL_HEARD_SOURCE);

      expect(run()).toEqual({ ok: true, scrolled: true });
      expect(btn.scrollIntoViewCalls).toEqual([{ block: "nearest", behavior: "instant" }]);
      expect(env.log).toEqual([]);
      expect(heard()).toBe(false);
      Object.assign(env.document, { visibilityState: "hidden" });
      expect(heard()).toBe("hidden");
      for (const frame of env.frames) frame();
      expect(heard()).toBe(true);

      expect(run()).toEqual({ ok: true });
      expect(btn.scrollIntoViewCalls.length).toBe(1);
      expect(btn.dispatched.length).toBeGreaterThan(0);
      for (const { clientX, clientY } of btn.dispatched) {
        expect([clientX, clientY]).toEqual([130, 590]);
      }
    });

    test(`${kind}: acts at once on an element that needs no scroll`, () => {
      expect(act(kind, button({ x: 100, y: 40, width: 60, height: 20 }))).not.toEqual([]);
      expect(env.frames).toEqual([]);
      expect(evalInFakeDom<unknown>(SCROLL_HEARD_SOURCE)).toBe(true);
    });
  }

  // A menu that closes on scroll would close under the pointer.
  test("an element partly outside the window is touched on what shows of it", () => {
    const btn = button({ x: 100, y: 590, width: 60, height: 40 });
    expect(act("tap", btn).at(-1)).toEqual(["click", 130, 595]);
    expect(btn.scrollIntoViewCalls).toEqual([]);
  });

  test("an element with something over it is scrolled to, and touched if that moves nothing", () => {
    const btn = button({ x: 100, y: 40, width: 60, height: 20 });
    env.document.body.append(btn.stamp("n1"));
    env.document.body.append(button({ x: 0, y: 0, width: 800, height: 100 }));
    const run = (scrolled?: boolean) =>
      evalInFakeDom<unknown>(
        performScript({ refId: "n1", action: { kind: "tap" }, scrolled }),
      );
    expect(run()).toEqual({ ok: true });
    expect(btn.scrollIntoViewCalls.length).toBe(1);
    expect(run(true)).toEqual({ ok: true });
    expect(btn.scrollIntoViewCalls.length).toBe(1);
    expect(btn.clickCount).toBe(2);
  });

  test("a child of the element counts as the element", () => {
    const btn = button({ x: 100, y: 40, width: 60, height: 20 });
    btn.append(new FakeEl("span", env.log, { rect: { x: 100, y: 40, width: 60, height: 20 } }));
    act("tap", btn);
    expect(btn.scrollIntoViewCalls).toEqual([]);
  });

  test("a disabled element is waited for before any scroll", () => {
    const btn = new FakeEl("button", env.log, { disabled: true }).stamp("n1");
    env.document.body.append(btn);
    const result = evalInFakeDom<Record<string, unknown>>(
      performScript({ refId: "n1", action: { kind: "tap" } }),
    );
    expect(result).toEqual(DISABLED);
    expect(btn.scrollIntoViewCalls).toEqual([]);
  });

  // Mutations captured: a click that stops at a shadow root, or that looks
  // like one from the keyboard; events without the window they happen in.
  test("the click leaves shadow roots, counts the taps and names its window", () => {
    const btn = button({ x: 100, y: 40, width: 60, height: 20 });
    act("doubleTap", btn);
    const of = (type: string) => btn.dispatched.filter((e) => e.type === type);
    expect(of("click").map((e) => e.composed)).toEqual([true, true]);
    for (const type of ["mousedown", "mouseup", "click"]) {
      expect(of(type).map((e) => e.detail)).toEqual([1, 2]);
    }
    expect(of("dblclick").map((e) => e.detail)).toEqual([2]);
    for (const event of btn.dispatched) expect(event.view).toBe(globalThis.window);
  });

  // Mutation captured: reading the position again after mousedown.
  test("the pointer stays where it went down when the page moves the element", () => {
    const rect = { x: 100, y: 40, width: 60, height: 20 };
    const btn = button(rect);
    btn.handlers.mousedown = () => {
      rect.x = 500;
    };
    expect(act("tap", btn).at(-1)).toEqual(["click", 130, 50]);
  });

  // What each says and takes was measured in WebKit.
  describe("a control that something around it disables", () => {
    const TYPED = { kind: "fill", value: "new", sensitive: false } as const;
    const ACTIONS = [TYPED, { kind: "press", key: "x" }, { kind: "clear" }, { kind: "tap" }, { kind: "focus" }] as const;
    /** A field, inside each of the elements given, from the outside in. */
    function inside(...around: FakeEl[]): FakeEl {
      let at: FakeEl = env.document.body;
      for (const el of around) at = at.append(el);
      return at.append(new FakeEl("input", env.log, { value: "old" })).stamp("n1");
    }
    const el = (tag: string, attrs: Record<string, string> = {}, disabled = false) => new FakeEl(tag, env.log, { attrs, disabled });
    const send = (action: object & { kind: string; key?: string }) =>
      evalInFakeDom<Record<string, unknown>>(performScript({ refId: "n1", action: action as never, ...(action.key ? { parsedKey: parsePressKey(action.key) } : {}) }));
    const isRead = (field: FakeEl) => {
      const states: unknown[] = [];
      const visit = (nodes: readonly SemanticNode[] = []) => nodes.forEach((node) => (node.value === field.value && states.push(node.states?.disabled), visit(node.children)));
      visit(evalInFakeDom<ReaderPayload>(readerScript(100)).nodes);
      // The numbers that the read gave are of the test again.
      (function forget(at: FakeEl): void {
        at.stamp("gone").children.forEach(forget);
      })(env.document.body);
      return states;
    };

    test.each([
      ["a fieldset", () => [el("fieldset", {}, true), el("div")]],
      ["a fieldset around another", () => [el("fieldset", {}, true), el("fieldset")]],
      ["aria-disabled of a group", () => [el("div", { role: "group", "aria-disabled": "true" }), el("div")]],
      ["aria-disabled around its component", () => [el("div", { role: "group", "aria-disabled": "true" }), el("my-field")]],
    ] as const)("%s: takes nothing, and is read as disabled", (name, around) => {
      const field = inside(...around());
      if (name.endsWith("component")) {
        const component = field.parentElement!;
        component.children.length = component.childNodes.length = 0;
        field.parentElement = null;
        component.appendToShadow(field);
      }
      expect(isRead(field)).toEqual([true]);
      field.stamp("n1");
      // What is only said to be disabled still takes the focus, in a browser too.
      const refused = name.startsWith("aria") ? ACTIONS.filter(({ kind }) => kind !== "focus" && kind !== "clear") : ACTIONS;
      for (const action of refused) expect(send(action)).toEqual(DISABLED);
      expect(field.value).toBe("old");
      expect(field.dispatched).toHaveLength(0);
      expect(env.document.activeElement).not.toBe(field);
    });

    test.each([
      ["the first legend of the fieldset", () => [el("fieldset", {}, true), el("legend")]],
      ["a fieldset that is not disabled", () => [el("fieldset")]],
      ["aria-disabled=false inside aria-disabled=true", () => [el("div", { "aria-disabled": "true" }), el("div", { "aria-disabled": "false" })]],
    ] as const)("%s: takes a text, and is read as enabled", (_name, around) => {
      const field = inside(...around());
      expect(isRead(field)).toEqual([undefined]);
      field.stamp("n1");
      expect(send(TYPED)).toEqual({ ok: true });
      expect(field.value).toBe("new");
    });

    test("only what can be disabled is", () => {
      const bar = env.document.body.append(el("div", { role: "toolbar", "aria-disabled": "true" }));
      bar.append(el("div", { role: "img", "data-testid": "picture" }));
      bar.append(el("div", { role: "button", "data-testid": "button" }));
      const pick = env.document.body.append(el("select"));
      pick.append(el("optgroup", {}, true)).append(el("option", { "data-testid": "option of a disabled group" }));
      pick.append(el("option", { "data-testid": "option" }));
      const form = env.document.body.append(el("fieldset", {}, true));
      const legend = form.append(el("legend")).append(el("select"));
      legend.append(el("option", { "data-testid": "option of the legend" }));
      form.append(el("select")).append(el("option", { "data-testid": "option of a disabled form" }));
      form.append(el("fieldset", { "data-testid": "fieldset of a disabled form" }));
      const grid = env.document.body.append(el("table", { role: "grid", "aria-disabled": "true" }));
      grid.append(el("tr", { "data-testid": "row" })).append(el("th", { "data-testid": "header" }));
      bar.append(el("a", { href: "#x", "data-testid": "link" }));
      bar.append(el("a", { "data-testid": "text" }));
      const said: Record<string, unknown> = {};
      const visit = (nodes: readonly SemanticNode[] = []) => nodes.forEach((node) => (node.testId && (said[node.testId] = node.states?.disabled), visit(node.children)));
      visit(evalInFakeDom<ReaderPayload>(readerScript(100)).nodes);
      expect(said).toEqual({
        picture: undefined, button: true, link: true, text: undefined, row: true, header: true, "fieldset of a disabled form": true,
        "option of a disabled group": true, option: undefined, "option of a disabled form": true, "option of the legend": undefined,
      });
    });

    test("the text of a button and the label of a field take no tap either", () => {
      const button = env.document.body.append(el("fieldset", {}, true)).append(el("button"));
      const label = env.document.body.append(el("label"));
      const field = Object.assign(label, { control: env.document.body.append(el("input", {}, true)) }).control;
      const said = env.document.body.append(el("div", { role: "button", "aria-disabled": "true" }));
      for (const around of [button, label, said]) {
        const text = around.append(el("span")).stamp("n1");
        for (const kind of ["tap", "doubleTap", "secondaryTap"]) expect(send({ kind })).toEqual(DISABLED);
        expect(send({ kind: "hover" })).toEqual({ ok: true });
        expect(text.dispatched.map((e) => e.type)).not.toContain("mousedown");
        text.stamp("gone");
      }
      field.disabled = false;
      label.children[0]!.stamp("n1");
      expect(send({ kind: "tap" })).toEqual({ ok: true });
      label.children[0]!.stamp("gone");
      field.disabled = true;
      label.append(el("a", { href: "#terms" })).append(el("span")).stamp("n1");
      expect(send({ kind: "tap" })).toEqual({ ok: true });
    });

    test("what can take a tap for itself takes it in the label of a disabled field", () => {
      const label = Object.assign(env.document.body.append(el("label")), { control: env.document.body.append(el("input", {}, true)) });
      const parts = [el("span", { role: "link" }), el("summary"), el("my-icon"), el("span", { tabindex: "0" }), new FakeEl("div", env.log, { isContentEditable: true })];
      for (const part of parts) {
        const text = label.append(part).append(el("span")).stamp("n1");
        expect(send({ kind: "tap" })).toEqual({ ok: true });
        text.stamp("gone");
      }
      // In a disabled button, nothing does.
      env.document.body.append(el("button", {}, true)).append(el("span", { tabindex: "0" })).stamp("n1");
      expect(send({ kind: "tap" })).toEqual(DISABLED);
    });

    test("the text that a component shows in its disabled button takes no tap", () => {
      const component = env.document.body.append(el("my-button"));
      const slot = component.appendToShadow(el("button", {}, true)).append(el("slot"));
      Object.assign(component.append(el("span")).stamp("n1"), { assignedSlot: slot });
      expect(send({ kind: "tap" })).toEqual(DISABLED);
    });

    test("a form is read when one of its fields has the name of a method", () => {
      const form = env.document.body.append(el("form", { "aria-label": "Search" }));
      const field = form.append(el("input", { name: "matches", "aria-label": "Matches" }, true));
      Object.assign(form, { matches: field });
      expect(isRead(field)).toEqual([true]);
    });

    test("a text is tapped in a form with a field named tagName", () => {
      const form = env.document.body.append(el("form"));
      form.append(el("span")).stamp("n1");
      Object.defineProperty(form, "tagName", { value: form.append(el("input")) });
      expect(send({ kind: "tap" })).toEqual({ ok: true });
    });

    test("Tab goes over it, a tap at its place leaves the field, and focus says why", () => {
      const before = env.document.body.append(el("input")).stamp("n1");
      const form = env.document.body.append(el("fieldset", {}, true));
      const button = form.append(new FakeEl("button", env.log, { rect: { x: 500, y: 500, width: 20, height: 20 } }));
      const after = env.document.body.append(el("input"));
      before.focus();
      expect(send({ kind: "press", key: "Tab" })).toEqual({ ok: true });
      expect(env.document.activeElement).toBe(after);
      expect(evalInFakeDom<object>(performScript({ refId: "root", action: { kind: "tap" }, point: { x: 510, y: 510 } }))).toEqual({ ok: true });
      expect(env.document.activeElement).not.toBe(after);
      before.stamp("gone");
      button.stamp("n1");
      expect(send({ kind: "focus" })).toEqual(DISABLED);
    });

    test("an option whose owner is in a disabled fieldset takes no key", () => {
      const owner = env.document.body.append(el("fieldset", {}, true)).append(el("input", { "aria-activedescendant": "row" }));
      env.document.body.append(el("li", { id: "row", role: "option" })).stamp("n1");
      expect(send({ kind: "press", key: "Enter" })).toEqual(OWNER_DISABLED);
      expect(owner.dispatched).toHaveLength(0);
    });
  });

  // Mutation captured: a dispatched click, which activates such a control.
  test("a control disabled by its fieldset is not clicked", () => {
    const fieldset = new FakeEl("fieldset", env.log, { disabled: true });
    env.document.body.append(fieldset);
    const btn = fieldset.append(new FakeEl("button", env.log)).stamp("n1");
    evalInFakeDom(performScript({ refId: "n1", action: { kind: "tap" } }));
    expect(btn.clickCount).toBe(0);
    expect(env.log).not.toContain("BUTTON:click");
  });
});

// WebKitGTK 2.54 sends these two while its window is behind the others.
const BEHIND_ON_LINUX = ["focusin", "focusout"];

describe("focus events the webview leaves out", () => {
  const isFocusEvent = (type: string) => FOCUS_EVENTS.some((one) => one === type);

  function twoFields(): { first: FakeEl; second: FakeEl } {
    const first = new FakeEl("input", env.log, { attrs: { type: "text" }, value: "x" }).stamp("n1");
    const second = new FakeEl("input", env.log, { attrs: { type: "text" }, value: "y" }).stamp("n2");
    env.document.body.append(first);
    env.document.body.append(second);
    first.focus();
    return { first, second };
  }
  const sentTo = (el: FakeEl) =>
    el.dispatched.map(({ type }) => type).filter(isFocusEvent);
  const act = (refId: string, action: Record<string, unknown>) =>
    evalInFakeDom(
      performScript({
        refId,
        action: action as never,
        ...(typeof action.key === "string" ? { parsedKey: parsePressKey(action.key) } : {}),
      }),
    );

  const ACTIONS = [
    ["focus", "n2", { kind: "focus" }],
    ["tap", "n2", { kind: "tap" }],
    ["fill", "n2", { kind: "fill", value: "z" }],
    ["clear", "n2", { kind: "clear" }],
    ["press", "n2", { kind: "press", key: "Home" }],
    ["Tab", "n1", { kind: "press", key: "Tab" }],
  ] as const;

  // WebView2 sends none while its window is behind the others.
  // Mutation captured: a plain `el.focus()` in any of these actions.
  for (const [name, refId, action] of ACTIONS) {
    test(`${name}: all four are sent, once and in the order of a browser`, () => {
      const { first, second } = twoFields();
      FakeEl.focusEvents = [];
      expect(act(refId, action)).toEqual({ ok: true });
      expect(env.document.activeElement).toBe(second);
      expect(sentTo(first)).toEqual(["blur", "focusout"]);
      expect(sentTo(second)).toEqual(["focus", "focusin"]);
      const order = env.log.filter((line) => /:(blur|focus)/.test(line));
      expect(order).toEqual(["INPUT:blur", "INPUT:focusout", "INPUT:focus", "INPUT:focusin"]);
      const eventOf = (el: FakeEl, type: string) => el.dispatched.find((event) => event.type === type);
      expect(eventOf(first, "blur")?.relatedTarget).toBe(second);
      expect(eventOf(second, "focusin")?.relatedTarget).toBe(first);
      // A listener on the document hears only the two that bubble, and one
      // outside a shadow root only what is composed.
      const flags = [...first.dispatched, ...second.dispatched]
        .filter(({ type }) => isFocusEvent(type))
        .map(({ type, bubbles, composed }) => [type, bubbles, composed]);
      expect(flags).toEqual([
        ["blur", false, true],
        ["focusout", true, true],
        ["focus", false, true],
        ["focusin", true, true],
      ]);
    });
  }

  // Mutation captured: only the `blur` sent after a webview that sent any.
  for (const [name, refId, action] of ACTIONS) {
    test(`${name}: a webview that sends only focusin and focusout gets the other two`, () => {
      const { first, second } = twoFields();
      FakeEl.focusEvents = BEHIND_ON_LINUX;
      expect(act(refId, action)).toEqual({ ok: true });
      expect(env.document.activeElement).toBe(second);
      expect(sentTo(first)).toEqual(["blur"]);
      expect(sentTo(second)).toEqual(["focus"]);
      expect(first.dispatched.find(({ type }) => type === "blur")?.relatedTarget).toBe(second);
      expect(second.dispatched.find(({ type }) => type === "focus")?.relatedTarget).toBe(first);
    });
  }

  test("the first field to get the focus hears it from the engine too", () => {
    const { first } = twoFields();
    env.document.activeElement = null;
    FakeEl.focusEvents = BEHIND_ON_LINUX;
    act("n1", { kind: "focus" });
    expect(sentTo(first)).toEqual(["focus"]);
  });

  test("the field a page passes the focus on to, on focusin, is the one that hears it", () => {
    const { first, second } = twoFields();
    const third = new FakeEl("input", env.log, { attrs: { type: "text" } });
    env.document.body.append(third);
    FakeEl.focusEvents = BEHIND_ON_LINUX;
    second.handlers.focusin = () => third.focus();
    act("n2", { kind: "tap" });
    expect(env.document.activeElement).toBe(third);
    expect([first, second, third].map(sentTo)).toEqual([["blur"], [], ["focus"]]);
  });

  // Mutation captured: listening on the element without `true`, which hears the
  // focusin that bubbles from the field and not its focus.
  for (const kind of ["tap", "press"] as const) {
    for (const [webview, sends, left] of [
      ["sends them all", FOCUS_EVENTS, []],
      ["sends only focusin and focusout", BEHIND_ON_LINUX, ["focus"]],
      ["sends none", [], ["focus", "focusin"]],
    ] as const) {
      test(`${kind} on an element that gives the focus to a field inside it: the field hears each once, from a webview that ${webview}`, () => {
        twoFields();
        const outer = new FakeEl("div", env.log, { attrs: { tabindex: "0" } }).stamp("n3");
        const inner = outer.append(new FakeEl("input", env.log, { attrs: { type: "text" } }));
        env.document.body.append(outer);
        outer.focus = () => inner.focus();
        FakeEl.focusEvents = sends;
        expect(act("n3", kind === "tap" ? { kind } : { kind, key: "Home" })).toEqual({ ok: true });
        expect(env.document.activeElement).toBe(inner);
        expect(sentTo(outer)).toEqual([]);
        expect(sentTo(inner)).toEqual([...left]);
      });
    }
  }

  test("a field inside the asked element that the page chose on blur hears no second focus", () => {
    const { first } = twoFields();
    const outer = new FakeEl("div", env.log, { attrs: { tabindex: "0" } }).stamp("n3");
    const inner = outer.append(new FakeEl("input", env.log, { attrs: { type: "text" } }));
    env.document.body.append(outer);
    FakeEl.focusEvents = FOCUS_EVENTS;
    first.handlers.blur = () => inner.focus();
    act("n3", { kind: "tap" });
    expect([first, outer, inner].flatMap(sentTo)).toEqual([]);
  });

  test("no listener of the engine stays on the fields", () => {
    const { first, second } = twoFields();
    FakeEl.focusEvents = FOCUS_EVENTS;
    act("n2", { kind: "focus" });
    expect([first, second].flatMap((el) => FOCUS_EVENTS.flatMap((type) => el.listeners[type] ?? []))).toEqual([]);
  });

  test("a webview that sends them all gets none from the engine", () => {
    const { first, second } = twoFields();
    FakeEl.focusEvents = FOCUS_EVENTS;
    expect(act("n2", { kind: "focus" })).toEqual({ ok: true });
    expect([...sentTo(first), ...sentTo(second)]).toEqual([]);
  });

  // Mutation captured: sending what the asked element did not hear to the one
  // the page chose, which the webview had told already.
  for (const [name, mover, type] of [
    ["the field that loses it", "first", "blur"],
    ["the field that gets it", "second", "focus"],
    ["the field that gets it, on focusin,", "second", "focusin"],
  ] as const) {
    test(`a webview that sends them gets none when ${name} passes the focus on`, () => {
      const fields = twoFields();
      const third = new FakeEl("input", env.log, { attrs: { type: "text" } });
      env.document.body.append(third);
      FakeEl.focusEvents = FOCUS_EVENTS;
      fields[mover].handlers[type] = () => third.focus();
      act("n2", { kind: "tap" });
      expect(env.document.activeElement).toBe(third);
      expect([fields.first, fields.second, third].flatMap(sentTo)).toEqual([]);
    });
  }

  test("a host that passes the focus to a field inside it: the field gets the events", () => {
    const { first } = twoFields();
    const host = new FakeEl("div", env.log, { attrs: { tabindex: "0" } }).stamp("n3");
    const inner = host.appendToShadow(new FakeEl("input", env.log, { attrs: { type: "text" } }));
    env.document.body.append(host);
    host.focus = () => inner.focus();
    FakeEl.focusEvents = [];
    act("n3", { kind: "focus" });
    expect(sentTo(first)).toEqual(["blur", "focusout"]);
    expect(sentTo(host)).toEqual([]);
    expect(sentTo(inner)).toEqual(["focus", "focusin"]);
  });

  test("an element that already has the focus gets none", () => {
    const { first } = twoFields();
    FakeEl.focusEvents = [];
    expect(act("n1", { kind: "focus" })).toEqual({ ok: true });
    expect(sentTo(first)).toEqual([]);
  });

  test("a control that refuses the focus takes no event from the one that has it", () => {
    const { first, second } = twoFields();
    FakeEl.focusEvents = [];
    second.disabled = true;
    act("n2", { kind: "focus" });
    expect([...sentTo(first), ...sentTo(second)]).toEqual([]);
  });

  test("a page that moves the focus on blur hears of no focus it did not keep", () => {
    const { first, second } = twoFields();
    const third = new FakeEl("input", env.log, { attrs: { type: "text" } });
    env.document.body.append(third);
    FakeEl.focusEvents = [];
    first.handlers.blur = () => third.focus();
    act("n2", { kind: "tap" });
    expect(sentTo(second)).toEqual([]);
  });
});

describe("tap focus default (defocus blur)", () => {
  function tapOn(kind: string): Record<string, unknown> {
    return evalInFakeDom<Record<string, unknown>>(
      performScript({ refId: "n1", action: { kind } as never }),
    );
  }

  function focusedInputWithButton(): { input: FakeEl; btn: FakeEl } {
    const input = new FakeEl("input", env.log, {
      attrs: { type: "text" },
      value: "x",
    });
    const btn = new FakeEl("button", env.log).stamp("n1");
    env.document.body.append(input);
    env.document.body.append(btn);
    input.focus();
    return { input, btn };
  }

  // Mutation captured: a focus that scrolls the page between mousedown and click.
  test("focus moves without scrolling, as with a mouse", () => {
    const btn = new FakeEl("button", env.log).stamp("n1");
    env.document.body.append(btn);
    evalInFakeDom(performScript({ refId: "n1", action: { kind: "tap" } }));
    expect(btn.focusCalls).toEqual([{ preventScroll: true }]);
  });

  test("focus moves after mousedown, not before it", () => {
    const { input, btn } = focusedInputWithButton();
    let seenAtMousedown: unknown = null;
    btn.handlers.mousedown = () => {
      seenAtMousedown = env.document.activeElement;
    };
    expect(tapOn("tap")).toEqual({ ok: true });
    expect(seenAtMousedown).toBe(input);
    expect(env.document.activeElement).toBe(btn);
  });

  test("blur is synthesized exactly once when focus() fired no blur (WebKitGTK 2.54)", () => {
    FakeEl.focusEvents = BEHIND_ON_LINUX;
    const { input } = focusedInputWithButton();
    let blurs = 0;
    input.handlers.blur = () => {
      blurs += 1;
    };
    expect(tapOn("tap")).toEqual({ ok: true });
    expect(blurs).toBe(1);
  });

  test("the first tap of a page fires no blur on body", () => {
    env.document.activeElement = env.document.body;
    env.document.body.append(new FakeEl("button", env.log).stamp("n1"));
    evalInFakeDom(performScript({ refId: "n1", action: { kind: "tap" } }));
    expect(env.log).not.toContain("BODY:blur");
  });

  test("the synthesized blur says where the focus went", () => {
    const first = new FakeEl("button", env.log);
    const second = new FakeEl("button", env.log).stamp("n1");
    const text = new FakeEl("p", env.log).stamp("n2");
    for (const el of [first, second, text]) env.document.body.append(el);
    const blurOf = (el: FakeEl) => el.dispatched.find(({ type }) => type === "blur");
    first.focus();
    FakeEl.focusEvents = BEHIND_ON_LINUX;
    evalInFakeDom(performScript({ refId: "n1", action: { kind: "tap" } }));
    expect(blurOf(first)?.relatedTarget).toBe(second);
    evalInFakeDom(performScript({ refId: "n2", action: { kind: "tap" } }));
    expect(blurOf(second)?.relatedTarget).toBe(null);
  });

  test("tapping inside a focusable parent focuses the parent", () => {
    const btn = new FakeEl("button", env.log);
    const icon = btn.append(new FakeEl("span", env.log)).stamp("n1");
    env.document.body.append(btn);
    evalInFakeDom(performScript({ refId: "n1", action: { kind: "tap" } }));
    expect(env.document.activeElement).toBe(btn);
    expect(icon.focusCalls).toEqual([]);
  });

  test("tapping what a button shows in a slot focuses the button", () => {
    const component = new FakeEl("div", env.log);
    const btn = component.appendToShadow(new FakeEl("button", env.log));
    const slot = btn.append(new FakeEl("slot", env.log));
    const label = component.append(new FakeEl("span", env.log)).stamp("n1");
    label.assignedSlot = slot;
    env.document.body.append(component);
    evalInFakeDom(performScript({ refId: "n1", action: { kind: "tap" } }));
    expect(component.shadowRoot?.activeElement).toBe(btn);
  });

  test("no second blur when the webview fires blur natively during focus()", () => {
    const { input, btn } = focusedInputWithButton();
    let blurs = 0;
    input.handlers.blur = () => {
      blurs += 1;
    };
    (btn as unknown as { focus: () => void }).focus = () => {
      input.dispatchEvent(new FakeEvent("blur"));
      env.document.activeElement = btn;
    };
    expect(tapOn("tap")).toEqual({ ok: true });
    expect(blurs).toBe(1);
    expect(env.document.activeElement).toBe(btn);
  });

  test("mousedown preventDefault keeps focus and fires no blur", () => {
    const { input, btn } = focusedInputWithButton();
    let blurs = 0;
    input.handlers.blur = () => {
      blurs += 1;
    };
    btn.handlers.mousedown = (event) => {
      event.preventDefault();
    };
    expect(tapOn("tap")).toEqual({ ok: true });
    expect(blurs).toBe(0);
    expect(env.document.activeElement).toBe(input);
  });

  test("tap on a non-focusable element blurs the focused element to body", () => {
    const input = new FakeEl("input", env.log, {
      attrs: { type: "text" },
      value: "x",
    });
    const div = new FakeEl("div", env.log).stamp("n1");
    env.document.body.append(input);
    env.document.body.append(div);
    input.focus();
    let blurs = 0;
    input.handlers.blur = () => {
      blurs += 1;
    };
    expect(tapOn("tap")).toEqual({ ok: true });
    expect(env.document.activeElement).toBe(env.document.body);
    expect(blurs).toBe(1);
  });

  test("doubleTap fires two click sequences then dblclick (pointer enters once, moves before each down)", () => {
    const btn = new FakeEl("button", env.log).stamp("n1");
    env.document.body.append(btn);
    expect(tapOn("doubleTap")).toEqual({ ok: true });
    expect(env.log).toEqual([
      "BUTTON:pointerover",
      "HTML:pointerenter",
      "BODY:pointerenter",
      "BUTTON:pointerenter",
      "BUTTON:mouseover",
      "HTML:mouseenter",
      "BODY:mouseenter",
      "BUTTON:mouseenter",
      "BUTTON:pointermove",
      "BUTTON:mousemove",
      "BUTTON:pointerdown",
      "BUTTON:mousedown",
      "BUTTON:pointerup",
      "BUTTON:mouseup",
      "BUTTON:click",
      "BUTTON:pointermove",
      "BUTTON:mousemove",
      "BUTTON:pointerdown",
      "BUTTON:mousedown",
      "BUTTON:pointerup",
      "BUTTON:mouseup",
      "BUTTON:click",
      "BUTTON:dblclick",
    ]);
  });

  // Mutations captured: a menu alone; the order of one system in the other.
  for (const [platform, order] of [
    ["MacIntel", ["mousedown", "contextmenu", "mouseup"]],
    ["Win32", ["mousedown", "mouseup", "contextmenu"]],
  ] as const) {
    test(`secondaryTap is the other button of the mouse, and gives the focus (${platform})`, () => {
      const real = Object.getOwnPropertyDescriptor(globalThis, "navigator");
      Object.defineProperty(globalThis, "navigator", { configurable: true, value: { platform } });
      try {
        const btn = new FakeEl("button", env.log).stamp("n1");
        env.document.body.append(btn);
        expect(tapOn("secondaryTap")).toEqual({ ok: true });
        expect(env.log.filter((line) => /mouse(down|up)|menu/.test(line))).toEqual(order.map((type) => `BUTTON:${type}`));
        expect(env.log).not.toContain("BUTTON:click");
        expect(env.document.activeElement).toBe(btn);
      } finally {
        if (real) Object.defineProperty(globalThis, "navigator", real);
      }
    });
  }

  test("engine declares doubleTap and secondaryTap (perform implements both)", () => {
    const engine = tauri({
      mode: "attach",
      expectedTitle: "Sample App (e2e)",
      ready: "document.readyState === 'complete'",
    });
    expect(engine.actions).toContain("doubleTap");
    expect(engine.actions).toContain("secondaryTap");
  });
});

describe("secure fields (executed reader source)", () => {
  test("a password input gets no value and no states.empty", () => {
    const password = new FakeEl("input", env.log, {
      attrs: { type: "password" },
      value: "secret",
    });
    const text = new FakeEl("input", env.log, {
      attrs: { type: "text" },
      value: "",
    });
    env.document.body.append(password);
    env.document.body.append(text);
    const payload = evalInFakeDom<{
      nodes: Array<{
        role?: string;
        value?: string;
        states?: Record<string, unknown>;
        attributes?: Record<string, string>;
      }>;
    }>(`${READER_SOURCE}({nodeCap: 800})`);
    const byType = new Map(
      payload.nodes.map((n) => [n.attributes?.type, n]),
    );
    const pw = byType.get("password");
    expect(pw?.states?.secure).toBe(true);
    expect(pw?.value).toBeUndefined();
    expect(pw?.states).not.toHaveProperty("empty");
    const tx = byType.get("text");
    expect(tx?.states?.empty).toBe(true);
  });
});

describe("claimed Meta chord dispatches metaKey (Meta variant of the claimed-dispatch tests)", () => {
  test("claimed Meta+Shift+f dispatches keydown/keyup with metaKey, no ctrlKey, inserts nothing", () => {
    const input = textInput("abc", 3);
    input.handlers = { keydown: (e) => e.preventDefault() };
    expect(pressOn(input, "Meta+Shift+f")).toEqual({ ok: true });
    expect(input.value).toBe("abc");
    expect(input.dispatched.map((e) => e.type)).toEqual(["keydown", "keyup"]);
    const down = input.dispatched[0]!;
    expect(down.key).toBe("F");
    expect(down.metaKey).toBe(true);
    expect(down.ctrlKey).toBe(false);
    expect(down.shiftKey).toBe(true);
    expect(down.altKey).toBe(false);
  });
});

describe("Tab with something in fullscreen", () => {
  const add = (tag: string, parent: FakeEl = env.document.body) =>
    parent.append(new FakeEl(tag, env.log, { ownerDocument: parent.ownerDocument }));
  /** Two buttons in `parent`, with one before and one after it. */
  function between(around: FakeEl, tag = "section") {
    add("button", around);
    const parent = add(tag, around);
    const [first, last] = [add("button", parent), add("button", parent)];
    add("button", around);
    return { parent, first, last };
  }
  let stamps = 0;
  const press = (el: FakeEl, key: string) => {
    const refId = `tab${++stamps}`;
    el.stamp(refId);
    const action = { kind: "press", key } as never;
    return evalInFakeDom(performScript({ refId, action, parsedKey: parsePressKey(key) }));
  };
  const END = { __e2eError: "UNSUPPORTED_CAPABILITY" };

  /** Tab goes from one to the other, and at the two ends it says that there is no more. */
  function staysIn({ first, last }: { first: FakeEl; last: FakeEl }) {
    const doc = first.ownerDocument!;
    expect(press(first, "Tab")).toEqual({ ok: true });
    expect(doc.activeElement).toBe(last);
    expect(press(last, "Tab")).toMatchObject(END);
    expect(press(last, "Shift+Tab")).toEqual({ ok: true });
    expect(doc.activeElement).toBe(first);
    expect(press(first, "Shift+Tab")).toMatchObject(END);
  }

  test("Tab stays in what is in fullscreen, and leaves it when that ends", () => {
    const { parent, first, last } = between(env.document.body);
    parent.enterFullscreen();
    staysIn({ first, last });
    // As at the ends of a modal dialog.
    const atTheEnd = press(last, "Tab");
    parent.fullscreen = false;
    Object.assign(env.document, { fullscreenElement: null });
    expect(press(last, "Tab")).toEqual({ ok: true });
    const dialog = between(env.document.body, "dialog");
    dialog.parent.modal = true;
    expect(press(dialog.last, "Tab")).toEqual(atTheEnd);
  });

  test("Tab from <body> goes to the first element of what is in fullscreen", () => {
    const { parent, first } = between(env.document.body);
    parent.enterFullscreen();
    env.document.activeElement = env.document.body;
    expect(keyboardPress("Tab")).toEqual({ ok: true });
    expect(env.document.activeElement).toBe(first);
  });

  test("Tab stays in what is in fullscreen in a frame, also under a dialog of the frame", () => {
    add("button");
    const doc = makeFakeFrameDocument(env.log);
    attachFrameDocument(add("iframe"), doc);
    add("button");
    const full = between(doc.body);
    full.parent.enterFullscreen();
    staysIn(full);
    const dialog = between(doc.body, "dialog");
    dialog.parent.modal = true;
    staysIn(dialog);
  });

  test("Tab goes into a frame that is in what is in fullscreen", () => {
    const { parent, last } = between(env.document.body);
    const doc = makeFakeFrameDocument(env.log);
    attachFrameDocument(add("iframe", parent), doc);
    const inside = add("button", doc.body);
    parent.enterFullscreen();
    expect(press(last, "Tab")).toEqual({ ok: true });
    expect(doc.activeElement).toBe(inside);
  });

  test("Tab does not go into a frame that is around what is in fullscreen", () => {
    const { parent, first, last } = between(env.document.body);
    const doc = makeFakeFrameDocument(env.log);
    attachFrameDocument(add("iframe"), doc);
    add("button", doc.body);
    parent.enterFullscreen();
    staysIn({ first, last });
  });

  test("with nothing in fullscreen, Tab asks for it once, and not for each element", () => {
    let asked = 0;
    Object.defineProperty(env.document, "fullscreenElement", { get: () => (asked++, null) });
    const { first, last } = between(env.document.body);
    for (let i = 0; i < 30; i++) add("button");
    expect(press(first, "Tab")).toEqual({ ok: true });
    expect(env.document.activeElement).toBe(last);
    expect(asked).toBeLessThan(5);
  });

  test("a modal dialog over what is in fullscreen keeps Tab", () => {
    between(env.document.body).parent.enterFullscreen();
    const dialog = between(env.document.body, "dialog");
    dialog.parent.modal = true;
    staysIn(dialog);
  });
});

describe("Tab honours a modal focus trap", () => {
  function button(stampId?: string): FakeEl {
    const btn = new FakeEl("button", env.log);
    if (stampId) btn.stamp(stampId);
    return btn;
  }

  test("a trap that wraps focus on Tab wins over the engine's precomputed next target", () => {
    // Dialog buttons precede the background button in DOM order, so the
    // old unconditional move would escape the dialog onto it.
    const d1 = new FakeEl("button", env.log);
    const d2 = button("n1");
    const bg = new FakeEl("button", env.log);
    d2.handlers = {
      keydown: (e) => {
        if (e.key === "Tab") {
          e.preventDefault();
          d1.focus();
        }
      },
    };
    env.document.body.append(d1);
    env.document.body.append(d2);
    env.document.body.append(bg);
    expect(pressOn(d2, "Tab")).toEqual({ ok: true });
    expect(env.document.activeElement).toBe(d1);
  });

  test("preventDefault alone (trap holds focus in place) stops the engine moving focus", () => {
    const bg = new FakeEl("button", env.log);
    const d1 = button("n1");
    const d2 = new FakeEl("button", env.log);
    d1.handlers = {
      keydown: (e) => {
        if (e.key === "Tab") e.preventDefault();
      },
    };
    env.document.body.append(bg);
    env.document.body.append(d1);
    env.document.body.append(d2);
    expect(pressOn(d1, "Tab")).toEqual({ ok: true });
    expect(env.document.activeElement).toBe(d1);
  });

  test("focus already moved by the handler (no preventDefault) is not overridden", () => {
    const bg = new FakeEl("button", env.log);
    const d1 = button("n1");
    const d2 = new FakeEl("button", env.log);
    d1.handlers = {
      keydown: () => {
        bg.focus();
      },
    };
    env.document.body.append(bg);
    env.document.body.append(d1);
    env.document.body.append(d2);
    expect(pressOn(d1, "Tab")).toEqual({ ok: true });
    expect(env.document.activeElement).toBe(bg);
  });

  test("Shift+Tab wrap inside the trap wins backwards", () => {
    const d1 = button("n1");
    const d2 = new FakeEl("button", env.log);
    const bg = new FakeEl("button", env.log);
    d1.handlers = {
      keydown: (e) => {
        if (e.key === "Tab" && e.shiftKey) {
          e.preventDefault();
          d2.focus();
        }
      },
    };
    env.document.body.append(d1);
    env.document.body.append(d2);
    env.document.body.append(bg);
    expect(pressOn(d1, "Shift+Tab")).toEqual({ ok: true });
    expect(env.document.activeElement).toBe(d2);
  });

  test("Tab from the last dialog button with the page inert is refused and never focuses the inert background", () => {
    const d1 = new FakeEl("button", env.log);
    const d2 = button("n1");
    const inertWrap = new FakeEl("div", env.log, { inert: true });
    const bg = new FakeEl("button", env.log);
    inertWrap.append(bg);
    env.document.body.append(d1);
    env.document.body.append(d2);
    env.document.body.append(inertWrap);
    const result = pressOn(d2, "Tab");
    expect(result.__e2eError).toBe("UNSUPPORTED_CAPABILITY");
    expect(env.document.activeElement).toBe(d2);
  });
});

describe("sweep: other focus-moving actions never reach an inert subtree", () => {
  /** Nothing was done yet: the engine asks again. */
  const INERT = { ok: true, unreachable: "is inside an inert subtree" };

  test("tap inside an inert subtree sends nothing, and the focus stays", () => {
    const input = new FakeEl("input", env.log, {
      attrs: { type: "text" },
      value: "x",
    });
    const wrap = new FakeEl("div", env.log, { inert: true });
    const btn = new FakeEl("button", env.log).stamp("n1");
    wrap.append(btn);
    env.document.body.append(input);
    env.document.body.append(wrap);
    input.focus();
    const result = evalInFakeDom<Record<string, unknown>>(
      performScript({ refId: "n1", action: { kind: "tap" } }),
    );
    expect(result).toEqual(INERT);
    expect(btn.dispatched).toEqual([]);
    expect(env.document.activeElement).toBe(input);
  });

  test("focus action on a button inside an inert subtree sends nothing", () => {
    const wrap = new FakeEl("div", env.log, { inert: true });
    const btn = new FakeEl("button", env.log).stamp("n1");
    wrap.append(btn);
    env.document.body.append(wrap);
    const result = focusOn();
    expect(result).toEqual(INERT);
    expect(btn.focusCalls).toEqual([]);
    expect(env.document.activeElement).not.toBe(btn);
  });
});

function hoverOn(refId: string): Record<string, unknown> {
  return evalInFakeDom<Record<string, unknown>>(
    performScript({ refId, action: { kind: "hover" } as never }),
  );
}

function fillOn(refId: string, value: string): Record<string, unknown> {
  return evalInFakeDom<Record<string, unknown>>(
    performScript({ refId, action: { kind: "fill", value } as never }),
  );
}

describe("hover dispatches the real pointer boundary sequence", () => {
  test("hover fires over/enter on target and ancestors (outer-to-inner, enter not bubbling) then moves", () => {
    const wrap = new FakeEl("div", env.log);
    const btn = new FakeEl("button", env.log).stamp("n1");
    wrap.append(btn);
    env.document.body.append(wrap);
    let entered = 0;
    btn.handlers.pointerenter = () => {
      entered += 1;
    };
    expect(hoverOn("n1")).toEqual({ ok: true });
    expect(entered).toBe(1);
    expect(env.log).toEqual([
      "BUTTON:pointerover",
      "HTML:pointerenter",
      "BODY:pointerenter",
      "DIV:pointerenter",
      "BUTTON:pointerenter",
      "BUTTON:mouseover",
      "HTML:mouseenter",
      "BODY:mouseenter",
      "DIV:mouseenter",
      "BUTTON:mouseenter",
      "BUTTON:pointermove",
      "BUTTON:mousemove",
    ]);
    const over = btn.dispatched.find((e) => e.type === "pointerover");
    const enter = btn.dispatched.find((e) => e.type === "pointerenter");
    expect(over?.bubbles).toBe(true);
    expect(enter?.bubbles).toBe(false);
    expect(over?.relatedTarget).toBeNull();
  });

  test("hovering the same element again only moves (no re-enter)", () => {
    const btn = new FakeEl("button", env.log).stamp("n1");
    env.document.body.append(btn);
    expect(hoverOn("n1")).toEqual({ ok: true });
    const after = btn.dispatched.length;
    expect(hoverOn("n1")).toEqual({ ok: true });
    expect(btn.dispatched.slice(after).map((e) => e.type)).toEqual([
      "pointermove",
      "mousemove",
    ]);
  });

  test("hovering a sibling leaves the previous element; common ancestors neither leave nor re-enter", () => {
    const wrap = new FakeEl("div", env.log);
    const a = new FakeEl("button", env.log).stamp("n1");
    const b = new FakeEl("button", env.log).stamp("n2");
    wrap.append(a);
    wrap.append(b);
    env.document.body.append(wrap);
    expect(hoverOn("n1")).toEqual({ ok: true });
    const mark = env.log.length;
    expect(hoverOn("n2")).toEqual({ ok: true });
    expect(env.log.slice(mark)).toEqual([
      "BUTTON:pointerout",
      "BUTTON:pointerleave",
      "BUTTON:mouseout",
      "BUTTON:mouseleave",
      "BUTTON:pointerover",
      "BUTTON:pointerenter",
      "BUTTON:mouseover",
      "BUTTON:mouseenter",
      "BUTTON:pointermove",
      "BUTTON:mousemove",
    ]);
    expect(wrap.dispatched.filter((e) => e.type === "pointerenter")).toHaveLength(1);
    expect(wrap.dispatched.filter((e) => e.type === "pointerleave")).toHaveLength(0);
    const out = a.dispatched.find((e) => e.type === "pointerout");
    expect(out?.relatedTarget).toBe(b);
    const over = b.dispatched.find((e) => e.type === "pointerover");
    expect(over?.relatedTarget).toBe(a);
    // move events themselves carry no related target;
    // only the boundary events (out/over/enter/leave) own that field.
    const pointerMove = b.dispatched.find((e) => e.type === "pointermove");
    const mouseMove = b.dispatched.find((e) => e.type === "mousemove");
    expect(pointerMove?.relatedTarget).toBeNull();
    expect(mouseMove?.relatedTarget).toBeNull();
  });

  test("moving from a parent into its child fires pointerout on the parent but no leave", () => {
    const wrap = new FakeEl("div", env.log).stamp("n1");
    const btn = new FakeEl("button", env.log).stamp("n2");
    wrap.append(btn);
    env.document.body.append(wrap);
    expect(hoverOn("n1")).toEqual({ ok: true });
    const mark = wrap.dispatched.length;
    expect(hoverOn("n2")).toEqual({ ok: true });
    const batch = wrap.dispatched.slice(mark).map((e) => e.type);
    expect(batch).toContain("pointerout");
    expect(batch).not.toContain("pointerleave");
    expect(btn.dispatched.filter((e) => e.type === "pointerenter")).toHaveLength(1);
  });

  test("tap moves the pointer first: it leaves the previously hovered element before pointerdown", () => {
    const a = new FakeEl("button", env.log).stamp("n1");
    const b = new FakeEl("button", env.log).stamp("n2");
    env.document.body.append(a);
    env.document.body.append(b);
    expect(hoverOn("n1")).toEqual({ ok: true });
    const mark = env.log.length;
    const result = evalInFakeDom<Record<string, unknown>>(
      performScript({ refId: "n2", action: { kind: "tap" } }),
    );
    expect(result).toEqual({ ok: true });
    const batch = env.log.slice(mark);
    expect(batch[0]).toBe("BUTTON:pointerout");
    expect(batch.indexOf("BUTTON:pointerleave")).toBeGreaterThan(0);
    expect(batch.indexOf("BUTTON:pointerdown")).toBeGreaterThan(
      batch.indexOf("BUTTON:pointerenter"),
    );
    expect(b.clickCount).toBe(1);
  });
});

// What real keys carry in a WKWebView, on a US keyboard:
// [keyCode on keydown and keyup, keyCode and charCode on keypress].
describe("the codes of a key", () => {
  const codesOf = (el: FakeEl) =>
    el.dispatched
      .filter(({ type }) => type.startsWith("key"))
      .map(({ type, keyCode, charCode, which }) => {
        expect(which).toBe(keyCode);
        return [type, keyCode, charCode];
      });
  const typed: Array<[string, number, number]> = [
    ["a", 65, 97],
    ["A", 65, 65],
    ["1", 49, 49],
    ["!", 49, 33],
    [".", 190, 46],
    ["-", 189, 45],
    ["'", 222, 39],
    ["/", 191, 47],
    [" ", 32, 32],
    ["\u4e2d", 0, 0x4e2d], // On no key of that keyboard.
  ];
  for (const [char, key, press] of typed) {
    test(`fill sends those of ${JSON.stringify(char)}`, () => {
      const input = env.document.body.append(new FakeEl("input", env.log)).stamp("n1");
      evalInFakeDom(performScript({ refId: "n1", action: { kind: "fill", value: char } as never }));
      expect(codesOf(input)).toEqual([
        ["keydown", key, 0],
        ["keypress", press, press],
        ["keyup", key, 0],
      ]);
    });
  }

  test("press sends those of Enter", () => {
    const btn = env.document.body.append(new FakeEl("button", env.log)).stamp("n1");
    pressOn(btn, "Enter");
    expect(codesOf(btn)).toEqual([
      ["keydown", 13, 0],
      ["keypress", 13, 13],
      ["keyup", 13, 0],
    ]);
  });

  test("press sends those of the other keys, and of a shortcut", () => {
    for (const [key, code] of [
      ["Escape", 27],
      ["Backspace", 8],
      ["ArrowLeft", 37],
      ["F1", 112],
      ["F12", 123],
      ["Control+k", 75],
    ] as const) {
      const input = env.document.body.append(new FakeEl("input", env.log)).stamp("n1");
      input.handlers = { keydown: (event) => event.preventDefault() };
      pressOn(input, key);
      expect(codesOf(input)).toEqual([
        ["keydown", code, 0],
        ["keyup", code, 0],
      ]);
      input.stamp("done");
    }
  });
});

describe("a prevented key keeps its character out of fill and keyboard.type", () => {
  test("filters by keyCode and charCode let their digits in", () => {
    const filters: Array<FakeEl["handlers"]> = [
      { keydown: (e) => void (e.keyCode > 57 && e.preventDefault()) },
      { keypress: (e) => void ((e.charCode < 48 || e.charCode > 57) && e.preventDefault()) },
    ];
    for (const handlers of filters) {
      const input = env.document.body.append(new FakeEl("input", env.log)).stamp("n1");
      input.handlers = handlers;
      evalInFakeDom(performScript({ refId: "n1", action: { kind: "fill", value: "a1b2" } as never }));
      expect(input.value).toBe("12");
      input.stamp("done");
    }
  });

  const digitsOnly = (event: FakeEvent) => {
    if (/^[a-z]$/.test(event.key ?? "")) event.preventDefault();
  };
  for (const type of ["keydown", "keypress"]) {
    test(`fill leaves out what ${type} prevents, and goes on`, () => {
      const input = new FakeEl("input", env.log).stamp("n1");
      input.handlers = { [type]: digitsOnly };
      env.document.body.append(input);
      const result = evalInFakeDom<unknown>(
        performScript({ refId: "n1", action: { kind: "fill", value: "a1" } as never }),
      );
      expect(result).toEqual({ ok: true });
      expect(input.value).toBe("1");
      expect(env.log.filter((line) => line.endsWith(":a"))).toEqual(
        type === "keydown"
          ? ["INPUT:keydown:a", "INPUT:keyup:a"]
          : ["INPUT:keydown:a", "INPUT:keypress:a", "INPUT:keyup:a"],
      );
      expect(env.log.filter((line) => line === "INPUT:beforeinput").length).toBe(1);
    });
  }
});

describe("a prevented keydown suppresses the emulated default (keyup still fires)", () => {
  test("Enter on a button prevented on keydown does not click; no keypress, keyup fires", () => {
    const btn = new FakeEl("button", env.log).stamp("n1");
    btn.handlers = {
      keydown: (e) => {
        if (e.key === "Enter") e.preventDefault();
      },
    };
    env.document.body.append(btn);
    expect(pressOn(btn, "Enter")).toEqual({ ok: true });
    expect(btn.clickCount).toBe(0);
    expect(btn.dispatched.map((e) => e.type)).toEqual(["keydown", "keyup"]);
  });

  test("Enter in a textarea prevented on keydown (mention popup) inserts no newline", () => {
    const ta = new FakeEl("textarea", env.log, { value: "hi @men" }).stamp("n1");
    ta.selectionStart = 7;
    ta.selectionEnd = 7;
    let accepted = 0;
    ta.handlers = {
      keydown: (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          accepted += 1;
        }
      },
    };
    env.document.body.append(ta);
    expect(pressOn(ta, "Enter")).toEqual({ ok: true });
    expect(accepted).toBe(1);
    expect(ta.value).toBe("hi @men");
    expect(ta.dispatched.map((e) => e.type)).toEqual(["keydown", "keyup"]);
  });

  test("Enter in a form input prevented on keydown does not submit", () => {
    const form = new FakeEl("form", env.log);
    const input = new FakeEl("input", env.log, {
      attrs: { type: "text" },
      value: "q",
    }).stamp("n1");
    input.handlers = { keydown: (e) => e.preventDefault() };
    form.append(input);
    env.document.body.append(form);
    expect(pressOn(input, "Enter")).toEqual({ ok: true });
    expect(form.submitCount).toBe(0);
  });

  test("Space on a button prevented on keydown (keybinding recorder) does not activate", () => {
    const btn = new FakeEl("button", env.log).stamp("n1");
    btn.handlers = { keydown: (e) => e.preventDefault() };
    env.document.body.append(btn);
    expect(pressOn(btn, "Space")).toEqual({ ok: true });
    expect(btn.clickCount).toBe(0);
    expect(btn.dispatched.map((e) => e.type)).toEqual(["keydown", "keyup"]);
  });

  test("Space on a checkbox prevented on keydown does not toggle it", () => {
    const box = new FakeEl("input", env.log, {
      attrs: { type: "checkbox" },
    }).stamp("n1");
    box.handlers = { keydown: (e) => e.preventDefault() };
    env.document.body.append(box);
    expect(pressOn(box, "Space")).toEqual({ ok: true });
    expect(box.checked).toBe(false);
    expect(box.clickCount).toBe(0);
  });

  test("a character prevented on keydown is not inserted and fires no input", () => {
    const input = textInput("ab", 2);
    input.handlers = { keydown: (e) => e.preventDefault() };
    expect(pressOn(input, "x")).toEqual({ ok: true });
    expect(input.value).toBe("ab");
    expect(input.dispatched.map((e) => e.type)).toEqual(["keydown", "keyup"]);
  });

  test("Backspace prevented on keydown deletes nothing", () => {
    const input = textInput("abc", 3);
    input.handlers = { keydown: (e) => e.preventDefault() };
    expect(pressOn(input, "Backspace")).toEqual({ ok: true });
    expect(input.value).toBe("abc");
  });

  test("ArrowLeft prevented on keydown does not move the caret", () => {
    const input = textInput("abcd", 2);
    input.handlers = { keydown: (e) => e.preventDefault() };
    expect(pressOn(input, "ArrowLeft")).toEqual({ ok: true });
    expect(input.selectionStart).toBe(2);
  });

  test("ArrowRight prevented on keydown does not adjust a range input", () => {
    const range = new FakeEl("input", env.log, {
      attrs: { type: "range", min: "0", max: "10" },
      value: "5",
    }).stamp("n1");
    range.handlers = { keydown: (e) => e.preventDefault() };
    env.document.body.append(range);
    expect(pressOn(range, "ArrowRight")).toEqual({ ok: true });
    expect(range.value).toBe("5");
    expect(range.dispatched.map((e) => e.type)).not.toContain("change");
  });

  test("Control+a prevented on keydown does not select all", () => {
    const input = textInput("abcd", 2);
    input.handlers = { keydown: (e) => e.preventDefault() };
    expect(pressOn(input, "Control+a")).toEqual({ ok: true });
    expect(input.selectionStart).toBe(2);
    expect(input.selectionEnd).toBe(2);
  });

  test("Space prevented on keyup does not activate the button (keyup default)", () => {
    const btn = new FakeEl("button", env.log).stamp("n1");
    btn.handlers = {
      keyup: (e) => {
        if (e.key === " ") e.preventDefault();
      },
    };
    env.document.body.append(btn);
    expect(pressOn(btn, "Space")).toEqual({ ok: true });
    expect(btn.clickCount).toBe(0);
    expect(btn.dispatched.map((e) => e.type)).toContain("keyup");
  });
});

describe("clearing a field fires input after the clear", () => {
  test("fill('') on a text input empties it and announces input (Solid signal syncs to empty)", () => {
    const input = textInput("draft", 5);
    let signal = "draft";
    input.handlers = {
      input: () => {
        signal = input.value;
      },
    };
    expect(fillOn("n1", "")).toEqual({ ok: true });
    expect(input.value).toBe("");
    expect(signal).toBe("");
    const inputs = input.dispatched.filter((e) => e.type === "input");
    expect(inputs).toHaveLength(1);
    expect(inputs[0]?.inputType).toBe("deleteContentBackward");
    expect(inputs[0]?.data).toBeNull();
  });

  test("fill with replacement text announces the clear before the insertions", () => {
    const input = textInput("old", 3);
    const seen: string[] = [];
    input.handlers = {
      input: () => {
        seen.push(input.value);
      },
    };
    expect(fillOn("n1", "new")).toEqual({ ok: true });
    expect(input.value).toBe("new");
    expect(seen).toEqual(["", "n", "ne", "new"]);
    const inputs = input.dispatched.filter((e) => e.type === "input");
    expect(inputs.map((e) => e.inputType)).toEqual([
      "deleteContentBackward",
      "insertText",
      "insertText",
      "insertText",
    ]);
  });

  test("fill('') on a textarea announces the clear", () => {
    const ta = new FakeEl("textarea", env.log, { value: "body" }).stamp("n1");
    env.document.body.append(ta);
    expect(fillOn("n1", "")).toEqual({ ok: true });
    expect(ta.value).toBe("");
    expect(ta.dispatched.filter((e) => e.type === "input")).toHaveLength(1);
  });

  test("fill('') on an accepting contenteditable clears via execCommand and announces input", async () => {
    const editor = new FakeEl("div", env.log, {
      isContentEditable: true,
      tabIndex: 0,
    }).stamp("n1");
    editor.appendText("old");
    env.document.body.append(editor);
    expect(await fillOn("n1", "")).toEqual({ ok: true });
    expect(env.document.execCommandCalls).toEqual([
      { command: "selectAllChildren", value: editor },
      { command: "selectionchange", value: null },
      { command: "delete", value: null },
    ]);
    const inputs = editor.dispatched.filter((e) => e.type === "input");
    expect(inputs).toHaveLength(1);
    expect(inputs[0]?.inputType).toBe("deleteContentBackward");
  });

  describe("on a part of an editor", () => {
    const actOn = (kind: "fill" | "clear", part: FakeEl) =>
      evalInFakeDom<Record<string, unknown>>(
        performScript({ refId: part.stamp("n1") && "n1", action: (kind === "fill" ? { kind, value: "ab" } : { kind }) as never }),
      );
    const editable = (tag = "div", text = "old") => {
      const el = new FakeEl(tag, env.log, { isContentEditable: true, tabIndex: tag === "div" ? 0 : undefined });
      el.appendText(text);
      return el;
    };
    const typesOf = (el: FakeEl, type: string) => el.dispatched.filter((e) => e.type === type);

    test("fill replaces that part only, and the keys go to the editor", async () => {
      const editor = editable();
      const line = editable("p");
      env.document.body.append(editor);
      editor.append(line);
      expect(await actOn("fill", line)).toEqual({ ok: true });
      expect(env.document.execCommandCalls).toEqual([
        { command: "selectAllChildren", value: line },
        { command: "selectionchange", value: null },
        { command: "delete", value: null },
        { command: "insertText", value: "a" },
        { command: "insertText", value: "b" },
      ]);
      expect(env.document.activeElement).toBe(editor);
      expect(typesOf(editor, "keydown")).toHaveLength(2);
      expect(typesOf(editor, "input")).toHaveLength(3);
      expect(line.dispatched).toEqual([]);
    });

    test("clear empties that part only, and the editor hears of it", async () => {
      const editor = editable();
      const line = editable("p");
      env.document.body.append(editor);
      editor.append(line);
      expect(await actOn("clear", line)).toEqual({ ok: true });
      expect(env.document.execCommandCalls).toEqual([
        { command: "selectAllChildren", value: line },
        { command: "selectionchange", value: null },
        { command: "delete", value: null },
      ]);
      expect(env.document.activeElement).toBe(editor);
      expect(typesOf(editor, "input").map((e) => e.inputType)).toEqual(["deleteContentBackward"]);
      expect(line.dispatched).toEqual([]);
    });

    test("a part that is empty has nothing to delete, which would join it with the one before", async () => {
      const commandsOf = async (kind: "fill" | "clear", text: string, child?: FakeEl) => {
        const editor = editable();
        const line = editable("p", text);
        if (child) line.append(child);
        env.document.body.append(editor);
        editor.append(line);
        env.document.execCommandCalls.length = 0;
        expect(await actOn(kind, line)).toEqual({ ok: true });
        env.document.body.textContent = "";
        return env.document.execCommandCalls.slice(2).map(({ command }) => command);
      };
      const typed = ["insertText", "insertText"];
      // Some editors keep a character without width in an empty line.
      for (const text of ["", "\n", "\ufeff\n", "\u200b"]) {
        expect(await commandsOf("fill", text)).toEqual(typed);
        expect(await commandsOf("clear", text)).toEqual([]);
      }
      // Two lines, a space that is kept, or something without text.
      for (const text of ["\n\n", "\u00a0"]) expect(await commandsOf("fill", text)).toEqual(["delete", ...typed]);
      const drawn = new FakeEl("my-drawing", env.log);
      drawn.appendToShadow(new FakeEl("p", env.log));
      for (const thing of [new FakeEl("img", env.log), new FakeEl("progress", env.log), drawn]) expect(await commandsOf("clear", "", thing)).toEqual(["delete"]);
      const fixed = new FakeEl("span", env.log, { attrs: { contenteditable: "false" } });
      expect(await commandsOf("clear", "", fixed)).toEqual(["delete"]);
    });

    test("fill is refused on a line without height, where no cursor can be", async () => {
      const editor = editable();
      const line = new FakeEl("p", env.log, { isContentEditable: true, rect: { x: 0, y: 0, width: 10, height: 0 } });
      env.document.body.append(editor);
      editor.append(line);
      expect(await actOn("fill", line)).toMatchObject({ __e2eError: "NOT_ACTIONABLE" });
      expect(env.document.execCommandCalls).toEqual([]);
      expect(await actOn("clear", line)).toEqual({ ok: true });
      // The whole of an empty editor can have none, and takes the cursor.
      const whole = new FakeEl("div", env.log, { isContentEditable: true, tabIndex: 0, rect: { x: 0, y: 0, width: 10, height: 0 } });
      editor.stamp("n0");
      line.stamp("n0");
      env.document.body.append(whole);
      expect(await actOn("fill", whole)).toEqual({ ok: true });
    });

    test("an editor that deletes by itself is told, and nothing else is deleted", async () => {
      const editor = editable();
      env.document.body.append(editor);
      const heard: unknown[] = [];
      editor.listeners.beforeinput = [(event) => {
        heard.push(event.inputType);
        if (event.inputType === "deleteContentBackward") event.preventDefault();
      }];
      expect(await actOn("fill", editor)).toEqual({ ok: true });
      expect(heard).toEqual(["deleteContentBackward", "insertText", "insertText"]);
      expect(env.document.execCommandCalls.map(({ command }) => command)).toEqual(["selectAllChildren", "selectionchange", "insertText", "insertText"]);
    });

    test("an editor writes each change before the next key", async () => {
      const editor = editable();
      env.document.body.append(editor);
      const seen: string[] = [];
      editor.listeners.beforeinput = [(event) => {
        const what = String(event.data ?? "delete");
        seen.push(what);
        queueMicrotask(() => seen.push(`${what} written`));
      }];
      await actOn("fill", editor);
      expect(seen).toEqual(["delete", "delete written", "a", "a written", "b", "b written"]);
      seen.length = 0;
      editor.focus();
      await evalInFakeDom(performScript({ refId: "root", action: { kind: "keyboard-type", text: "cd" } as never }));
      expect(seen).toEqual(["c", "c written", "d", "d written"]);
    });

    test("the editor hears of each change once, though the webview says it too", async () => {
      const editor = editable();
      env.document.body.append(editor);
      type Listener = (event: object) => void;
      const listening = new Set<Listener>();
      const stopped: string[] = [];
      const said = (command: string, isTrusted: boolean) => ({ isTrusted, stopImmediatePropagation: () => stopped.push(`${command} ${isTrusted}`) });
      Object.assign(env.document.defaultView as object, {
        addEventListener: (type: string, listener: Listener, capture: boolean) => type === "beforeinput" && capture && listening.add(listener),
        removeEventListener: (type: string, listener: Listener, capture: boolean) => type === "beforeinput" && capture && listening.delete(listener),
      });
      let isBroken = false;
      Object.assign(env.document, {
        execCommand: (command: string) => {
          for (const isTrusted of [true, false]) listening.forEach((listener) => listener(said(command, isTrusted)));
          if (isBroken) throw new Error("no command");
          return true;
        },
      });
      expect(await actOn("fill", editor)).toEqual({ ok: true });
      expect(stopped).toEqual(["delete true", "insertText true", "insertText true"]);
      expect(listening.size).toBe(0);
      isBroken = true;
      expect(await actOn("clear", editor)).toMatchObject({ __e2eError: "UNSUPPORTED_CAPABILITY" });
      expect(listening.size).toBe(0);
    });

    test("the page has the focus for as long as the editor keeps it", async () => {
      let isInFront = false;
      let asked = 0;
      // The answer of the webview, or one that the page put there.
      Object.assign(env.document, { hasFocus: () => (asked++, isInFront) });
      const hasFocus = () => (env.document as unknown as { hasFocus(): boolean }).hasFocus();
      const field = new FakeEl("input", env.log, { value: "old" });
      const editor = editable();
      const heard: boolean[] = [];
      editor.listeners.focus = [() => heard.push(hasFocus())];
      env.document.body.append(field);
      env.document.body.append(editor);
      expect(await actOn("fill", field)).toEqual({ ok: true });
      expect(hasFocus()).toBe(false);
      field.stamp("n0");
      for (const kind of ["clear", "fill"] as const) {
        expect(await actOn(kind, editor)).toEqual({ ok: true });
        expect(hasFocus()).toBe(true);
        field.focus();
        expect(hasFocus()).toBe(false);
      }
      expect(heard).toEqual([true, true]);
      isInFront = true;
      asked = 0;
      expect(hasFocus()).toBe(true);
      expect(asked).toBe(1);
      // It is for the last editor that the test acted on.
      isInFront = false;
      editor.stamp("n0");
      const other = editable();
      env.document.body.append(other);
      expect(await actOn("fill", other)).toEqual({ ok: true });
      expect(hasFocus()).toBe(true);
      editor.focus();
      expect(hasFocus()).toBe(false);
    });

    test("a field that gives the focus away when it is emptied still gets the first character", async () => {
      const before = new FakeEl("input", env.log, { value: "9" });
      const field = new FakeEl("input", env.log, { value: "9" });
      env.document.body.append(before);
      env.document.body.append(field);
      // As a code with one field for each digit, which goes back.
      field.listeners.input = [() => field.value === "" && before.focus()];
      field.stamp("n1");
      expect(await evalInFakeDom<unknown>(performScript({ refId: "n1", action: { kind: "fill", value: "5" } as never }))).toEqual({ ok: true });
      expect([before.value, field.value]).toEqual(["9", "5"]);
    });

    // Mutation captured: looking for the focus only before the page had its turn.
    test("the keys follow the focus that the page moves once a script ends", async () => {
      const heard: string[] = [];
      const listenTo = (el: FakeEl, name: string) => {
        el.listeners.keydown = [(event) => heard.push(name + (event as unknown as { key: string }).key)];
        return el;
      };
      for (const [name, last] of [
        ["editor", listenTo(editable(), "new ")],
        ["field", listenTo(new FakeEl("input", env.log, { value: "" }), "new ")],
        ["button", listenTo(new FakeEl("button", env.log), "new ")],
      ] as const) {
        heard.length = 0;
        const first = listenTo(editable(), "old ");
        first.listeners.input = [(event) => {
          if ((event as unknown as { data: string }).data === "a") void Promise.resolve().then(() => last.focus());
        }];
        env.document.body.append(first);
        env.document.body.append(last);
        first.stamp("n1");
        const fill = performScript({ refId: "n1", action: { kind: "fill", value: "abc" } as never });
        expect(await evalInFakeDom<unknown>(fill)).toEqual({ ok: true });
        // Where no text goes, the rest is lost.
        expect([name, ...heard]).toEqual([name, "old a", ...(name === "button" ? [] : ["new b", "new c"])]);
        first.stamp("n0");
        env.document.body.textContent = "";
      }
    });

    // Mutation captured: losing the rest when the focus is nowhere for a moment.
    test("what is left is handed back when the page takes the focus away for a moment", async () => {
      for (const [isLocked, isLater] of [[true, true], [true, false], [false, true], [false, false]]) {
        // The page still has the editor: it is waited for, and not taken back.
        const editor = Object.assign(editable(), { isConnected: true });
        editor.listeners.input = [(event) => {
          if ((event as unknown as { data: string }).data !== "a") return;
          const leave = () => {
            if (isLocked) editor.isContentEditable = false;
            editor.blur();
          };
          if (isLater) void Promise.resolve().then(leave);
          else leave();
        }];
        env.document.body.append(editor);
        editor.stamp("n1");
        const type = (action: object) => evalInFakeDom<unknown>(performScript({ refId: "n1", action: action as never }));
        expect(await type({ kind: "fill", value: "abc" })).toEqual({ ok: true, left: "bc" });
        const rest = { kind: "keyboard-type", text: "bc", isRest: true };
        expect(await type(rest)).toEqual({ ok: true, left: "bc" });
        editor.isContentEditable = true;
        expect(await type(rest)).toEqual({ ok: true, left: "bc" });
        editor.focus();
        expect(await type(rest)).toEqual({ ok: true });
        expect(env.document.execCommandCalls.filter(({ command }) => command === "insertText").map(({ value }) => value).slice(-3)).toEqual(["a", "b", "c"]);
        editor.stamp("n0");
        env.document.body.textContent = "";
      }
    });

    test("characters without width are deleted from the whole of an editor", async () => {
      for (const [text, commands] of [["\u200b", 1], ["\n", 0], ["", 0]] as const) {
        const editor = editable("div", text);
        env.document.body.append(editor);
        env.document.execCommandCalls.length = 0;
        expect(await actOn("clear", editor)).toEqual({ ok: true });
        expect(env.document.execCommandCalls.filter(({ command }) => command === "delete")).toHaveLength(commands);
        env.document.body.textContent = "";
      }
    });

    test("the editor can be more than one level up", async () => {
      const editor = editable();
      const list = editable("ul", "");
      const item = editable("li");
      env.document.body.append(editor);
      editor.append(list);
      list.append(item);
      expect(await actOn("fill", item)).toEqual({ ok: true });
      expect(typesOf(editor, "keydown")).toHaveLength(2);
      expect(list.dispatched).toEqual([]);
    });

    test("a field inside an editor keeps its own keys", async () => {
      const editor = editable();
      const field = new FakeEl("input", env.log, { isContentEditable: true, value: "old" });
      env.document.body.append(editor);
      editor.append(field);
      expect(await actOn("fill", field)).toEqual({ ok: true });
      expect(field.value).toBe("ab");
      expect(typesOf(field, "keydown")).toHaveLength(2);
      Object.assign(env.document, { activeElement: null });
      expect(await actOn("clear", field)).toEqual({ ok: true });
      expect(field.value).toBe("");
      expect(env.document.activeElement).toBe(field);
      expect(editor.dispatched).toEqual([]);
      expect(env.document.execCommandCalls).toEqual([]);
    });

    test("an editable part inside a fixed one is an editor of its own", async () => {
      const outer = editable();
      const fixed = new FakeEl("div", env.log);
      const inner = editable();
      env.document.body.append(outer);
      outer.append(fixed);
      fixed.append(inner);
      expect(await actOn("fill", inner)).toEqual({ ok: true });
      expect(env.document.execCommandCalls[0]).toEqual({ command: "selectAllChildren", value: inner });
      expect(env.document.activeElement).toBe(inner);
      expect(typesOf(inner, "keydown")).toHaveLength(2);
      expect(outer.dispatched).toEqual([]);
    });

    test("in a page that is all editable, the editor is the body", async () => {
      const { body, documentElement } = env.document;
      body.isContentEditable = documentElement.isContentEditable = true;
      const line = editable("p");
      body.append(line);
      expect(await actOn("fill", line)).toEqual({ ok: true });
      expect(typesOf(body, "keydown")).toHaveLength(2);
      expect(documentElement.dispatched).toEqual([]);
    });

    for (const hasOwn of [false, true]) {
      test(`in a web component, the selection is that of its ${hasOwn ? "root" : "window, when the root has none"}`, async () => {
        const host = new FakeEl("div", env.log);
        env.document.body.append(host);
        const editor = editable();
        const line = editable("p");
        editor.append(line);
        host.appendToShadow(editor);
        const own: unknown[] = [];
        const root = editor.getRootNode() as unknown as Record<string, unknown>;
        if (hasOwn) root.getSelection = () => ({ selectAllChildren: (node: unknown) => own.push(node) });
        await actOn("clear", line);
        expect(own.map((node) => node === line)).toEqual(hasOwn ? [true] : []);
        expect(env.document.execCommandCalls.map(({ command }) => command)).toEqual([...(hasOwn ? [] : ["selectAllChildren"]), "selectionchange", "delete"]);
      });
    }
  });

  test("fill('') on a refusing contenteditable is UNSUPPORTED and fakes no input", () => {
    const editor = new FakeEl("div", env.log, {
      isContentEditable: true,
      tabIndex: 0,
    }).stamp("n1");
    editor.appendText("first line");
    env.document.body.append(editor);
    env.document.execCommandResult = false;
    const result = fillOn("n1", "");
    expect(result.__e2eError).toBe("UNSUPPORTED_CAPABILITY");
    expect(editor.dispatched.map((e) => e.type)).not.toContain("input");
    expect(editor.textContent).toBe("first line");
  });

  test("keyboard.type with replace and empty text announces the clear", () => {
    const input = textInput("draft", 5);
    input.focus();
    const result = evalInFakeDom<Record<string, unknown>>(
      performScript({
        refId: "root",
        action: { kind: "keyboard-type", text: "", replace: true } as never,
      }),
    );
    expect(result).toEqual({ ok: true });
    expect(input.value).toBe("");
    expect(input.dispatched.filter((e) => e.type === "input")).toHaveLength(1);
  });

  test("clear action announces deleteContentBackward after emptying an input", () => {
    const input = textInput("abc", 3);
    const result = evalInFakeDom<Record<string, unknown>>(
      performScript({ refId: "n1", action: { kind: "clear" } as never }),
    );
    expect(result).toEqual({ ok: true });
    expect(input.value).toBe("");
    const inputs = input.dispatched.filter((e) => e.type === "input");
    expect(inputs).toHaveLength(1);
    expect(inputs[0]?.inputType).toBe("deleteContentBackward");
  });
});

describe("synthetic KeyboardEvents carry a US-layout code", () => {

  test("press derivations: letters, digits, shifted symbols and punctuation", () => {
    const cases: Array<[string, string, string]> = [
      ["a", "a", "KeyA"],
      ["z", "z", "KeyZ"],
      ["A", "A", "KeyA"],
      ["1", "1", "Digit1"],
      ["!", "!", "Digit1"],
      ["$", "$", "Digit4"],
      [")", ")", "Digit0"],
      ["-", "-", "Minus"],
      ["_", "_", "Minus"],
      ["=", "=", "Equal"],
      ["[", "[", "BracketLeft"],
      ["]", "]", "BracketRight"],
      [";", ";", "Semicolon"],
      ["'", "'", "Quote"],
      [",", ",", "Comma"],
      [".", ".", "Period"],
      ["/", "/", "Slash"],
      ["?", "?", "Slash"],
      ["`", "`", "Backquote"],
      ["~", "~", "Backquote"],
    ];
    for (const [key, , code] of cases) {
      const input = textInput("", 0);
      expect(pressOn(input, key)).toEqual({ ok: true });
      const down = input.dispatched.find((e) => e.type === "keydown");
      const up = input.dispatched.find((e) => e.type === "keyup");
      expect(down?.code).toBe(code);
      expect(up?.code).toBe(code);
      env.document.body.children.splice(
        env.document.body.children.indexOf(input),
        1,
      );
      input.parentElement = null;
    }
  });

  test("press derivations: Tab carries code Tab", () => {
    const first = new FakeEl("button", env.log).stamp("n1");
    const second = new FakeEl("button", env.log);
    env.document.body.append(first);
    env.document.body.append(second);
    expect(pressOn(first, "Tab")).toEqual({ ok: true });
    expect(env.document.activeElement).toBe(second);
    const down = first.dispatched.find((e) => e.type === "keydown");
    expect(down?.key).toBe("Tab");
    expect(down?.code).toBe("Tab");
  });

  test("press derivations: named keys (Space carries key ' ' and code Space)", () => {
    const cases: Array<[string, string]> = [
      ["Space", "Space"],
      ["Enter", "Enter"],
      ["Escape", "Escape"],
      ["Backspace", "Backspace"],
      ["Delete", "Delete"],
      ["ArrowDown", "ArrowDown"],
      ["ArrowLeft", "ArrowLeft"],
      ["Home", "Home"],
      ["End", "End"],
      ["F5", "F5"],
    ];
    for (const [key, code] of cases) {
      const btn = new FakeEl("button", env.log).stamp("n1");
      env.document.body.append(btn);
      expect(pressOn(btn, key)).toEqual({ ok: true });
      const down = btn.dispatched.find((e) => e.type === "keydown");
      expect(down?.code).toBe(code);
      if (key === "Space") expect(down?.key).toBe(" ");
      // Fresh peer trees reuse n1 stamps across cases in this env;
      // remove this button so later collects never see two n1s.
      env.document.body.children.splice(
        env.document.body.children.indexOf(btn),
        1,
      );
      btn.parentElement = null;
    }
  });

  test("Shift+a derives KeyA for the uppercase key", () => {
    const input = textInput("", 0);
    expect(pressOn(input, "Shift+a")).toEqual({ ok: true });
    const down = input.dispatched.find((e) => e.type === "keydown");
    expect(down?.key).toBe("A");
    expect(down?.code).toBe("KeyA");
  });

  test("a claimed Ctrl chord derives code from the dispatched key", () => {
    const input = textInput("abc", 3);
    input.handlers = { keydown: (e) => e.preventDefault() };
    expect(pressOn(input, "Control+f")).toEqual({ ok: true });
    const down = input.dispatched.find((e) => e.type === "keydown");
    expect(down?.key).toBe("f");
    expect(down?.code).toBe("KeyF");
    expect(down?.ctrlKey).toBe(true);
  });

  test("fill typing derives code per character, including space as Space", () => {
    const input = textInput("", 0);
    expect(fillOn("n1", "a1 ")).toEqual({ ok: true });
    const codes = input.dispatched
      .filter((e) => e.type === "keydown")
      .map((e) => e.code);
    expect(codes).toEqual(["KeyA", "Digit1", "Space"]);
  });

  test("a character with no US position derives an empty code", () => {
    const input = textInput("", 0);
    expect(fillOn("n1", "é")).toEqual({ ok: true });
    const down = input.dispatched.find((e) => e.type === "keydown");
    expect(down?.key).toBe("é");
    expect(down?.code).toBe("");
  });
});

describe("opacity-0 reads as hidden in the reader (tab order stays native)", () => {
  interface ReaderTestNode {
    role?: string;
    name?: string;
    text?: string;
    children?: ReaderTestNode[];
  }
  function readNodes(): ReaderTestNode[] {
    return evalInFakeDom<{ nodes: ReaderTestNode[] }>(
      `${READER_SOURCE}({nodeCap: 800})`,
    ).nodes;
  }
  function flatNames(nodes: ReaderTestNode[]): string[] {
    const out: string[] = [];
    const walk = (ns: ReaderTestNode[] | undefined) => {
      for (const n of ns ?? []) {
        out.push(n.name ?? n.text ?? "");
        walk(n.children);
      }
    };
    walk(nodes);
    return out;
  }
  function labelledButton(label: string, opacity?: string): FakeEl {
    const btn = new FakeEl("button", env.log, {
      ...(opacity !== undefined ? { opacity } : {}),
    });
    btn.appendText(label);
    return btn;
  }

  test("a button with computed opacity 0 is omitted; a visible sibling stays", () => {
    env.document.body.append(labelledButton("HiddenBtn", "0"));
    env.document.body.append(labelledButton("VisibleBtn"));
    const names = flatNames(readNodes());
    expect(names).not.toContain("HiddenBtn");
    expect(names).toContain("VisibleBtn");
  });

  test("a button under an opacity-0 ancestor is omitted (subtree pruned)", () => {
    const wrap = new FakeEl("div", env.log, { opacity: "0" });
    wrap.append(labelledButton("InsideHidden"));
    env.document.body.append(wrap);
    env.document.body.append(labelledButton("OutsideVisible"));
    const names = flatNames(readNodes());
    expect(names).not.toContain("InsideHidden");
    expect(names).toContain("OutsideVisible");
  });

  test("a mid-transition opacity (> 0) on an ancestor stays visible", () => {
    const wrap = new FakeEl("div", env.log, { opacity: "0.5" });
    wrap.append(labelledButton("FadingIn"));
    env.document.body.append(wrap);
    const names = flatNames(readNodes());
    expect(names).toContain("FadingIn");
  });

  test("opacity 0 on the root body empties the tree", () => {
    env.document.body.append(labelledButton("AnyBtn"));
    env.document.body.opacity = "0";
    expect(readNodes()).toEqual([]);
  });

  test("Tab lands on a button under an opacity-0 ancestor (native tab order keeps opacity-0 focusables)", () => {
    const first = new FakeEl("button", env.log).stamp("n1");
    const wrap = new FakeEl("div", env.log, { opacity: "0" });
    const hiddenBtn = new FakeEl("button", env.log);
    wrap.append(hiddenBtn);
    const third = new FakeEl("button", env.log);
    env.document.body.append(first);
    env.document.body.append(wrap);
    env.document.body.append(third);
    // opacity is not a focusability criterion in native
    // sequential focus navigation (spec checkVisibility() likewise
    // ignores it), so Tab keeps the stop even though the reader
    // hides the subtree above.
    expect(hiddenBtn.checkVisibility()).toBe(true);
    expect(pressOn(first, "Tab")).toEqual({ ok: true });
    expect(env.document.activeElement).toBe(hiddenBtn);
  });

  test("Tab lands on a button that itself has opacity 0", () => {
    const first = new FakeEl("button", env.log).stamp("n1");
    const ghostBtn = new FakeEl("button", env.log, { opacity: "0" });
    env.document.body.append(first);
    env.document.body.append(ghostBtn);
    expect(ghostBtn.checkVisibility()).toBe(true);
    expect(pressOn(first, "Tab")).toEqual({ ok: true });
    expect(env.document.activeElement).toBe(ghostBtn);
  });

  test("Tab lands on a button under a mid-transition opacity ancestor", () => {
    const first = new FakeEl("button", env.log).stamp("n1");
    const wrap = new FakeEl("div", env.log, { opacity: "0.5" });
    const fadingBtn = new FakeEl("button", env.log);
    wrap.append(fadingBtn);
    env.document.body.append(first);
    env.document.body.append(wrap);
    expect(pressOn(first, "Tab")).toEqual({ ok: true });
    expect(env.document.activeElement).toBe(fadingBtn);
  });
});

describe("press on an aria-activedescendant option reaches its focusable owner", () => {
  // Mirrors the command palette: keyboard focus stays in the combobox
  // input, the highlighted `<li role=option>` is not focusable, and
  // the Enter handler lives on the input (a sibling subtree, so
  // bubbling from the option never reaches it).
  function paletteScene() {
    const input = new FakeEl("input", env.log, {
      attrs: {
        type: "text",
        role: "combobox",
        id: "palette-input",
        "aria-activedescendant": "palette-row-0",
      },
      value: "",
    });
    const list = new FakeEl("ul", env.log, { attrs: { role: "listbox" } });
    const option = new FakeEl("li", env.log, {
      attrs: { id: "palette-row-0", role: "option" },
    }).stamp("n1");
    option.appendText("Open folder");
    list.append(option);
    env.document.body.append(input);
    env.document.body.append(list);
    return { input, option };
  }

  test("Enter on the active-descendant option dispatches to the combobox owner and runs its handler", () => {
    const { input, option } = paletteScene();
    let picked = 0;
    input.handlers = {
      keydown: (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          picked += 1;
        }
      },
    };
    expect(pressOn(option, "Enter")).toEqual({ ok: true });
    expect(picked).toBe(1);
    expect(option.dispatched).toHaveLength(0);
    expect(input.dispatched.map((e) => e.type)).toEqual(["keydown", "keyup"]);
    expect(env.document.activeElement).toBe(input);
  });

  test("ArrowDown on the active-descendant option dispatches to the owner", () => {
    const { input, option } = paletteScene();
    let arrows = 0;
    input.handlers = {
      keydown: (e) => {
        if (e.key === "ArrowDown") arrows += 1;
      },
    };
    expect(pressOn(option, "ArrowDown")).toEqual({ ok: true });
    expect(arrows).toBe(1);
    expect(option.dispatched).toHaveLength(0);
  });

  test("a character pressed on the active-descendant option inserts into the owner input", () => {
    const { input, option } = paletteScene();
    input.selectionStart = 0;
    input.selectionEnd = 0;
    expect(pressOn(option, "x")).toEqual({ ok: true });
    expect(input.value).toBe("x");
    expect(option.dispatched).toHaveLength(0);
  });

  test("an option of a disabled owner is refused, as the owner itself is", () => {
    const { input, option } = paletteScene();
    input.setAttribute("aria-disabled", "true");
    expect(pressOn(option, "Enter")).toEqual(OWNER_DISABLED);
    expect(pressOn(input.stamp("n1"), "Enter")).toEqual(DISABLED);
    expect([...input.dispatched, ...option.dispatched]).toHaveLength(0);
    expect(env.document.activeElement).not.toBe(input);

    input.setAttribute("aria-disabled", "false");
    option.stamp("n1");
    input.stamp("n2");
    expect(pressOn(option, "Enter")).toEqual({ ok: true });
  });

  test("an owner that takes the focus comes before a disabled one", () => {
    const locked = env.document.body.append(new FakeEl("input", env.log, { disabled: true, attrs: { "aria-activedescendant": "palette-row-0" } }));
    const { input, option } = paletteScene();
    expect(pressOn(option, "Enter")).toEqual({ ok: true });
    expect([locked, input].map((el) => el.dispatched.filter((event) => event.type === "keydown").length)).toEqual([0, 1]);
  });

  test("an option that no owner claims via aria-activedescendant is refused, never a silent ok", () => {
    const { input, option } = paletteScene();
    input.setAttribute("aria-activedescendant", "palette-row-9");
    const result = pressOn(option, "Enter");
    expect(result.__e2eError).toBe("NOT_ACTIONABLE");
    expect(option.dispatched).toHaveLength(0);
    expect(input.dispatched).toHaveLength(0);
  });

  test("a non-focusable owner claiming the option via aria-activedescendant does not reroute", () => {
    const { input, option } = paletteScene();
    void input;
    const fakeOwner = new FakeEl("div", env.log, {
      attrs: { "aria-activedescendant": "palette-row-0" },
    });
    env.document.body.append(fakeOwner);
    // The real combobox no longer claims the row; only the plain
    // (non-focusable) div does, so there is no focusable owner.
    input.setAttribute("aria-activedescendant", "palette-row-9");
    const result = pressOn(option, "Enter");
    expect(result.__e2eError).toBe("NOT_ACTIONABLE");
    expect(option.dispatched).toHaveLength(0);
    expect(fakeOwner.dispatched).toHaveLength(0);
  });

  test("press on a non-focusable navigation container still dispatches to its handler (baseline)", () => {
    // The tree container pattern: suites press global shortcuts on
    // getByRole("navigation") (nav.press("Control+p") etc.), which
    // is not focusable; baseline dispatched the keys there.
    const nav = new FakeEl("nav", env.log, {
      attrs: { role: "navigation" },
    }).stamp("n1");
    env.document.body.append(nav);
    let claimed = 0;
    nav.handlers = {
      keydown: (e) => {
        if (e.key === "p" && e.ctrlKey) {
          e.preventDefault();
          claimed += 1;
        }
      },
    };
    expect(pressOn(nav, "Control+p")).toEqual({ ok: true });
    expect(claimed).toBe(1);
    expect(nav.dispatched.map((e) => e.type)).toEqual(["keydown", "keyup"]);
  });

  test("ArrowDown on a non-focusable container still dispatches and scrolls it (baseline)", () => {
    const wrap = new FakeEl("div", env.log, {
      overflow: "auto",
      scrollHeight: 400,
      clientHeight: 100,
    }).stamp("n1");
    env.document.body.append(wrap);
    expect(pressOn(wrap, "ArrowDown")).toEqual({ ok: true });
    expect(wrap.scrollTop).toBe(40);
    expect(wrap.dispatched.map((e) => e.type)).toContain("keydown");
  });

  test("Escape on a plain non-focusable element still dispatches to its handler (baseline)", () => {
    const div = new FakeEl("div", env.log).stamp("n1");
    env.document.body.append(div);
    let seen = 0;
    div.handlers = {
      keydown: (e) => {
        if (e.key === "Escape") seen += 1;
      },
    };
    expect(pressOn(div, "Escape")).toEqual({ ok: true });
    expect(seen).toBe(1);
  });

  test("a treeitem with no activedescendant owner is refused, never a silent ok", () => {
    const item = new FakeEl("div", env.log, {
      attrs: { role: "treeitem", id: "tree-row-1" },
    }).stamp("n1");
    env.document.body.append(item);
    const result = pressOn(item, "Enter");
    expect(result.__e2eError).toBe("NOT_ACTIONABLE");
    expect(item.dispatched).toHaveLength(0);
  });

  test("a native <option> element with no owner is refused, never a silent ok", () => {
    const opt = new FakeEl("option", env.log).stamp("n1");
    env.document.body.append(opt);
    const result = pressOn(opt, "Enter");
    expect(result.__e2eError).toBe("NOT_ACTIONABLE");
    expect(opt.dispatched).toHaveLength(0);
  });

  test("press on a focusable option (tabindex) still dispatches to the option itself", () => {
    const { input, option } = paletteScene();
    option.setAttribute("tabindex", "-1");
    let seen = 0;
    option.handlers = {
      keydown: (e) => {
        if (e.key === "Enter") seen += 1;
      },
    };
    expect(pressOn(option, "Enter")).toEqual({ ok: true });
    expect(seen).toBe(1);
    expect(input.dispatched).toHaveLength(0);
    expect(env.document.activeElement).toBe(option);
  });
});

describe("a field with a picker", () => {
  /** What the field of a browser makes of a text. */
  const TAKES: Record<string, (text: string) => string> = {
    date: (text) => (/^\d{4}-\d\d-\d\d$/.test(text) ? text : ""),
    time: (text) => (/^[01]\d:\d\d$/.test(text) ? text : ""),
    "datetime-local": (text) => (/^\d{4}-\d\d-\d\dT\d\d:\d\d(:00)?$/.test(text) ? text.slice(0, 16) : ""),
    month: (text) => (/^\d{4}-\d\d$/.test(text) ? text : ""),
    week: (text) => (/^\d{4}-W\d\d$/.test(text) ? text : ""),
    color: (text) => (/^#[\da-f]{6}$/i.test(text) ? text.toLowerCase() : "#000000"),
    range: (text) => (/^[\d.]+$/.test(text) ? String(Math.min(100, Number(text))) : "50"),
  };
  function picker(type: string, value: string): FakeEl {
    const el = env.document.body.append(new FakeEl("input", env.log, { attrs: { type } })).stamp("n1");
    let now = value;
    Object.defineProperty(el, "value", { get: () => now, set: (text: string) => (now = TAKES[type]!(text)) });
    return el;
  }
  const send = (action: object) => evalInFakeDom<Record<string, unknown>>(performScript({ refId: "n1", action: action as never }));
  const fill = (value: string) => send({ kind: "fill", value });
  const type = (text: string) => send({ kind: "keyboard-type", text });
  const heard = (el: FakeEl) => el.dispatched.map((event) => event.type);

  test.each([
    ["date", "", "2026-12-27"],
    ["time", "", "10:30"],
    ["datetime-local", "", "2026-12-27T10:30"],
    ["month", "", "2026-12"],
    ["week", "", "2026-W52"],
    ["color", "#000000", "#FF0000"],
    ["range", "50", "70"],
  ])("%s takes the whole text at once, with one input and one change", (kind, before, text) => {
    for (const how of ["fill", "type"]) {
      const el = picker(kind, before);
      const values: string[] = [];
      for (const name of ["input", "change"]) el.addEventListener(name, () => values.push(el.value));
      if (how === "type") el.focus();
      expect(how === "type" ? type(text) : fill(text)).toEqual({ ok: true });
      expect(values).toEqual([text.toLowerCase(), text.toLowerCase()].map((value) => (kind === "color" ? value : text)));
      expect(heard(el)).toEqual(["input", "change"]);
      expect(env.document.activeElement).toBe(el);
      // Nothing more when the focus leaves.
      env.document.body.append(new FakeEl("button", env.log)).focus();
      expect(heard(el)).toEqual(["input", "change"]);
      el.stamp("gone");
    }
  });

  test.each([
    ["date", "2026-01-02", "27/12/2026", ""],
    ["color", "#00ff00", "nope", "#000000"],
    ["range", "30", "700", "100"],
  ])("%s keeps its value, in silence, when it does not take the text", (kind, before, text, taken) => {
    const el = picker(kind, before);
    el.focus();
    for (const answer of [fill(text), type(text)]) {
      expect(answer).toMatchObject({ __e2eError: "UNSUPPORTED_CAPABILITY" });
      expect(answer.message).toMatch(/^(fill|keyboard\.type): /);
      expect(answer.message).toContain(`does not take ${JSON.stringify(text)}: its value would be ${JSON.stringify(taken)}`);
    }
    expect([el.value, heard(el)]).toEqual([before, []]);
  });

  test.each([
    ["datetime-local", "2026-12-27T10:30:00", "2026-12-27T10:30"],
    ["range", "0.30", "0.3"],
  ])("%s takes %s, which it writes in another way", (kind, text, value) => {
    const el = picker(kind, "");
    expect([fill(text), el.value, heard(el)]).toEqual([{ ok: true }, value, ["input", "change"]]);
  });

  test("a text field that becomes a date as it gets the focus is filled as one", () => {
    const el = picker("date", "");
    el.setAttribute("type", "text");
    el.addEventListener("focus", () => el.setAttribute("type", "date"));
    expect([fill("2026-12-27"), el.value, heard(el)]).toEqual([{ ok: true }, "2026-12-27", ["input", "change"]]);
  });

  test("where the browser has no such field, it is typed as a text", () => {
    const el = env.document.body.append(new FakeEl("input", env.log, { attrs: { type: "month" }, value: "" })).stamp("n1");
    Object.defineProperty(el, "type", { value: "text" });
    expect(fill("ab")).toEqual({ ok: true });
    expect([el.value, heard(el).filter((name) => name === "keydown").length]).toEqual(["ab", 2]);
  });

  test.each([{ kind: "fill", value: "ab" }, { kind: "clear" }])("%p asks for the focus once, also when the page takes it away", (action) => {
    const other = env.document.body.append(new FakeEl("input", env.log));
    const el = env.document.body.append(new FakeEl("input", env.log, { value: "old" })).stamp("n1");
    let times = 0;
    el.addEventListener("focus", () => (times++, other.focus()));
    expect([send(action), times]).toEqual([{ ok: true }, 1]);
  });

  test("one that is locked as it gets the focus is not written", () => {
    const el = picker("date", "2026-01-02");
    el.addEventListener("focus", () => Object.assign(el, { readOnly: true }));
    expect(fill("2026-12-27")).toEqual({ ok: true, unreachable: "is locked as it gets the focus" });
    expect([el.value, heard(el)]).toEqual(["2026-01-02", []]);
  });

  // Mutation captured: looking at the lock only in a field with a picker.
  test.each(["input", "textarea"])("a text %s that is locked as it gets the focus keeps its text", (tag) => {
    for (const lock of ["readOnly", "disabled"]) {
      for (const action of [{ kind: "fill", value: "new" }, { kind: "clear" }]) {
        env.document.body.children.length = 0;
        const el = env.document.body.append(new FakeEl(tag, env.log, { value: "old" })).stamp("n1");
        el.addEventListener("focus", () => Object.assign(el, { [lock]: true }));
        expect(send(action)).toEqual({ ok: true, unreachable: "is locked as it gets the focus" });
        expect([el.value, heard(el)]).toEqual(["old", []]);
        // It was only for a moment.
        Object.assign(el, { [lock]: false });
        expect(send(action)).toEqual({ ok: true });
        expect(el.value).toBe(action.value ?? "");
      }
    }
  });

  test("a field that is unlocked as it gets the focus is filled after a tap", () => {
    const el = env.document.body.append(new FakeEl("input", env.log, { value: "old" })).stamp("n1");
    Object.assign(el, { readOnly: true });
    el.addEventListener("focus", () => Object.assign(el, { readOnly: false }));
    expect(fill("new")).toEqual({ ok: true, unreachable: "is read-only" });
    expect(send({ kind: "tap" })).toEqual({ ok: true });
    expect(fill("new")).toEqual({ ok: true });
    expect(el.value).toBe("new");
  });

  test("an element of another kind is refused at once, and not waited for", () => {
    env.document.body.append(new FakeEl("button", env.log, { disabled: true })).stamp("n1");
    expect(fill("x")).toMatchObject({ __e2eError: "NOT_ACTIONABLE" });
    expect(send({ kind: "clear" })).toMatchObject({ __e2eError: "NOT_ACTIONABLE" });
    expect(send({ kind: "selectOption", value: "x" })).toMatchObject({ __e2eError: "UNSUPPORTED_CAPABILITY" });
  });

  test.each([{ kind: "fill", value: "" }, { kind: "clear" }])("%p empties a date once, and is refused by a range", (action) => {
    const date = picker("date", "2026-01-02");
    expect([send(action), send(action), date.value, heard(date)]).toEqual([{ ok: true }, { ok: true }, "", ["input", "change"]]);
    date.stamp("gone");
    const range = picker("range", "30");
    expect(send(action)).toMatchObject({ __e2eError: "UNSUPPORTED_CAPABILITY", message: expect.stringContaining('its value would be "50"') });
    expect([range.value, heard(range)]).toEqual(["30", []]);
  });
});

describe("ControlOrMeta", () => {
  test.each([
    ["MacIntel", "metaKey", "ctrlKey"],
    ["Win32", "ctrlKey", "metaKey"],
    ["Linux x86_64", "ctrlKey", "metaKey"],
  ] as const)("is the key of the computer of the page (%s)", (platform, held, free) => {
    const real = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: { platform } });
    try {
      const input = textInput("hello", 2);
      input.handlers = { keydown: (event) => event.key === "k" && event.preventDefault() };
      expect(pressOn(input, "ControlOrMeta+k")).toEqual({ ok: true });
      expect(input.dispatched[0]).toMatchObject({ key: "k", [held]: true, [free]: false });
      expect(pressOn(input, "ControlOrMeta+a")).toEqual({ ok: true });
      expect([input.selectionStart, input.selectionEnd]).toEqual([0, 5]);
    } finally {
      if (real) Object.defineProperty(globalThis, "navigator", real);
    }
  });
});

describe("selectOption", () => {
  type Option = FakeEl & { selected: boolean; label: string };
  function select(labels: readonly string[], chosen: readonly number[] = [0], parent = env.document.body): { el: FakeEl; options: Option[]; values: () => string[] } {
    const el = parent.append(new FakeEl("select", env.log)).stamp("n1");
    const options = labels.map((label, index) =>
      Object.assign(el.append(new FakeEl("option", env.log, { value: `v${index}` })), { label, index, selected: chosen.includes(index) }));
    Object.assign(el, { options });
    Object.defineProperty(el, "selectedIndex", { set: (at: number) => options.forEach((option, index) => (option.selected = index === at)) });
    return { el, options, values: () => options.filter((option) => option.selected).map((option) => option.value) };
  }
  const choose = (value: unknown) =>
    evalInFakeDom<Record<string, unknown>>(performScript({ refId: "n1", action: { kind: "selectOption", value } as never }));
  const heard = (el: FakeEl) => el.dispatched.map((event) => event.type);

  test.each([["Green"], ["  Green\n"], [{ label: "Green" }], [{ value: "v1" }], [{ index: 1 }]])("chooses %j, with the focus, one input and one change", (wanted) => {
    const { el, values } = select(["Red", " Green", "Blue"]);
    const seen: string[][] = [];
    for (const name of ["input", "change"]) el.addEventListener(name, () => seen.push(values()));
    expect(choose(wanted)).toEqual({ ok: true });
    expect([heard(el), seen]).toEqual([["input", "change"], [["v1"], ["v1"]]]);
    expect(env.document.activeElement).toBe(el);
  });

  test("a text is a label, and not a value", () => {
    const { el, values } = select(["Red", "Green"]);
    expect(choose("v1")).toEqual({ ok: true, unreachable: 'has no option "v1"' });
    expect(choose({ index: 2 })).toEqual({ ok: true, unreachable: 'has no option {"index":2}' });
    expect([values(), heard(el), env.document.activeElement]).toEqual([["v0"], [], null]);
  });

  test("one that was chosen already is no change", () => {
    const { el, options } = select(["Red", "Green"], [1]);
    options[1]!.disabled = true;
    expect(choose("Green")).toEqual({ ok: true });
    expect([heard(el), env.document.activeElement]).toEqual([[], el]);
  });

  test("a disabled one, or in a disabled group, is waited for by its name", () => {
    const { el, options, values } = select(["Red", "Green", "Blue"]);
    options[1]!.disabled = true;
    const group = new FakeEl("optgroup", env.log, { disabled: true });
    options[2]!.parentElement = group;
    for (const name of ["Green", "Blue"]) {
      expect(choose(name)).toEqual({ ok: true, unreachable: `has an option "${name}" that is disabled` });
    }
    expect([values(), heard(el), env.document.activeElement]).toEqual([["v0"], [], null]);
    options[1]!.disabled = false;
    expect([choose("Green"), values()]).toEqual([{ ok: true }, ["v1"]]);
  });

  test("of two with one label, it is the one that can be chosen", () => {
    const { options, values } = select(["Red", "Green", "Green"]);
    options[1]!.disabled = true;
    expect([choose("Green"), values()]).toEqual([{ ok: true }, ["v2"]]);
  });

  test("of two with one label, the one that is chosen stays", () => {
    const { el, values } = select(["Red", "Green", "Green"], [2]);
    expect([choose("Green"), values(), heard(el)]).toEqual([{ ok: true }, ["v2"], []]);
  });

  test("a list that is locked as it gets the focus is not changed", () => {
    const { el, values } = select(["Red", "Green"]);
    el.addEventListener("focus", () => (el.disabled = true));
    expect([choose("Green"), values()]).toEqual([{ ok: true, unreachable: "changed as it got the focus" }, ["v0"]]);
  });

  test("of several that are chosen, it ends as the only one", () => {
    const { el, values } = select(["Red", "Green", "Blue"], [0, 1]);
    expect([choose("Green"), values(), heard(el)]).toEqual([{ ok: true }, ["v1"], ["input", "change"]]);
    expect([choose("Green"), heard(el).length]).toEqual([{ ok: true }, 2]);
  });

  test("options written again as it gets the focus are looked for again", () => {
    const { el, values } = select(["Red", "Green"]);
    el.addEventListener("focus", () => {
      el.stamp("gone");
      const again = select(["Green", "Red"], [1]);
      Object.assign(el, { options: again.options });
      again.el.stamp("gone");
      el.stamp("n1");
    });
    expect(choose("Green")).toEqual({ ok: true, unreachable: "changed as it got the focus" });
    expect([values(), heard(el)]).toEqual([["v0"], []]);
  });

  test("a disabled select is waited for, and what is no select is refused", () => {
    const { el } = select(["Red", "Green"]);
    el.disabled = true;
    expect(choose("Green")).toEqual(DISABLED);
    el.disabled = false;
    el.inert = true;
    expect(choose("Green")).toEqual({ ok: true, unreachable: "is inside an inert subtree" });
    expect(heard(el)).toEqual([]);
    el.stamp("gone");
    env.document.body.append(new FakeEl("input", env.log)).stamp("n1");
    expect(choose("Green")).toMatchObject({ __e2eError: "UNSUPPORTED_CAPABILITY", message: expect.stringContaining("not a <select>") });
  });

  test("a tap on an option is refused, and names selectOption", () => {
    const { el, options, values } = select(["Red", "Green"]);
    el.stamp("gone");
    options[1]!.stamp("n1");
    for (const kind of ["tap", "doubleTap"] as const) {
      const refused = { __e2eError: "UNSUPPORTED_CAPABILITY", message: expect.stringContaining("selectOption") };
      expect(evalInFakeDom<object>(performScript({ refId: "n1", action: { kind } }))).toMatchObject(refused);
      expect(evalInFakeDom<object>(performScript({ refId: "root", action: { kind }, point: { x: 5, y: 5 } }))).toMatchObject(refused);
    }
    expect([options[1]!.dispatched, values()]).toEqual([[], ["v0"]]);
    expect(evalInFakeDom<object>(performScript({ refId: "n1", action: { kind: "hover" } }))).toEqual({ ok: true });
  });

  test("the engine declares it", () => {
    const engine = tauri({ mode: "attach", bridgePort: 9999, expectedTitle: "x", ready: "true" });
    expect(engine.actions).toContain("selectOption");
  });
});
