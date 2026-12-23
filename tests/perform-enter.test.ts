import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parsePressKey, performScript } from "../src/perform.ts";
import { FakeEl, evalInFakeDom, installFakeDom, type FakeDomEnv } from "./fake-dom.ts";

/** Enter in a form. The expected results are those of real keys in a WKWebView. */

let env: FakeDomEnv;

beforeEach(() => {
  env = installFakeDom();
});

afterEach(() => {
  env.restore();
});

const press = (key: string) =>
  evalInFakeDom<Record<string, unknown>>(
    performScript({
      refId: "n1",
      action: { kind: "press", key } as never,
      parsedKey: parsePressKey(key),
    }),
  );
const pressEnter = () => press("Enter");

const input = (type: string) => new FakeEl("input", env.log, { attrs: { type } });
const button = (attrs: Record<string, string> = {}, disabled = false) =>
  new FakeEl("button", env.log, { attrs, disabled });

/** A form in the page with these controls; the first one has the focus. */
function formWith(...controls: FakeEl[]): FakeEl {
  const form = new FakeEl("form", env.log);
  for (const control of controls) form.append(control);
  controls[0]?.stamp("n1");
  env.document.body.append(form);
  return form;
}

describe("Enter in a form with a submit button", () => {
  for (const type of ["text", "number", "date", "range", "checkbox", "radio"]) {
    test(`from a ${type} input, clicks the button and leaves the rest to it`, () => {
      const field = input(type);
      const submit = button();
      const form = formWith(field, submit);
      expect(pressEnter()).toEqual({ ok: true });
      expect(submit.clickCount).toBe(1);
      expect(form.submitCount).toBe(0);
      expect(field.checked).toBe(false);
      expect(env.log.filter((line) => /key|click/.test(line))).toEqual([
        "INPUT:keydown:Enter",
        "INPUT:keypress:Enter",
        "BUTTON:click",
        "INPUT:keyup:Enter",
      ]);
    });
  }

  test("a button of an unknown type is a submit button", () => {
    const submit = button({ type: "save" });
    formWith(input("text"), submit);
    pressEnter();
    expect(submit.clickCount).toBe(1);
  });

  test("the first submit button counts, not a reset or a plain one", () => {
    const others = [button({ type: "reset" }), button({ type: "button" })];
    const first = button({ type: "submit" });
    const second = button();
    formWith(input("text"), ...others, first, second);
    pressEnter();
    expect([...others, first, second].map((b) => b.clickCount)).toEqual([0, 0, 1, 0]);
  });

  test("<input type=submit> and <input type=image> are submit buttons", () => {
    for (const type of ["submit", "image"]) {
      const submit = input(type);
      const field = input("text");
      const form = formWith(field, submit);
      pressEnter();
      expect(submit.clickCount).toBe(1);
      field.stamp("done");
      form.stamp("done");
    }
  });

  test("a disabled first button stops it, even with another one enabled", () => {
    const enabled = button();
    const form = formWith(input("text"), button({}, true), enabled);
    expect(pressEnter()).toEqual({ ok: true });
    expect(enabled.clickCount).toBe(0);
    expect(form.submitCount).toBe(0);
  });

  test("a button disabled by its fieldset stops it", () => {
    const fieldset = new FakeEl("fieldset", env.log, { disabled: true });
    fieldset.append(button());
    const form = formWith(input("text"), fieldset);
    pressEnter();
    expect(form.submitCount).toBe(0);
  });

  test("a button outside the form counts when it names it; one of another form does not", () => {
    const form = formWith(input("text"), input("text"));
    const other = new FakeEl("form", env.log);
    const foreign = button();
    other.append(foreign);
    const outside = new FakeEl("button", env.log, { form });
    env.document.body.append(other);
    env.document.body.append(outside);
    pressEnter();
    expect([foreign.clickCount, outside.clickCount]).toEqual([0, 1]);
  });
});

describe("Enter in a form without a submit button", () => {
  const submits: Array<[string, string[], number]> = [
    ["its single text field submits", ["text"], 1],
    ["a number is a text field", ["number"], 1],
    ["checkboxes and dates do not count", ["text", "checkbox", "date"], 1],
    ["an input of an unknown type is a text field", ["postcode"], 1],
    ["two text fields do not submit", ["text", "text"], 0],
    ["a range does not submit for a text field", ["range", "text"], 0],
    ["a checkbox alone does not submit", ["checkbox"], 0],
    ["a date alone does not submit", ["date"], 0],
  ];
  for (const [name, types, count] of submits) {
    test(name, () => {
      const form = formWith(...types.map(input));
      expect(pressEnter()).toEqual({ ok: true });
      expect(form.submitCount).toBe(count);
    });
  }

  test("a disabled text field still counts", () => {
    const disabled = new FakeEl("input", env.log, { disabled: true });
    const form = formWith(input("text"), disabled);
    pressEnter();
    expect(form.submitCount).toBe(0);
  });
});

describe("Enter that opens a picker", () => {
  for (const type of ["file", "color"]) {
    test(`clicks a ${type} input, in a form or not`, () => {
      const field = input(type);
      const submit = button();
      const form = formWith(field, submit);
      expect(pressEnter()).toEqual({ ok: true });
      expect([field.clickCount, submit.clickCount, form.submitCount]).toEqual([1, 0, 0]);
      field.stamp("done");

      const alone = input(type).stamp("n1");
      env.document.body.append(alone);
      expect(pressEnter()).toEqual({ ok: true });
      expect(alone.clickCount).toBe(1);
    });
  }
});

describe("a prevented keypress", () => {
  const prevent = { keypress: (event: { preventDefault(): void }) => event.preventDefault() };

  test("does not submit, and keyup still fires", () => {
    const field = input("text");
    field.handlers = prevent;
    const submit = button();
    formWith(field, submit);
    expect(pressEnter()).toEqual({ ok: true });
    expect(submit.clickCount).toBe(0);
    expect(field.dispatched.map((e) => e.type)).toEqual(["keydown", "keypress", "keyup"]);
  });

  test("does not insert the character", () => {
    const field = input("text").stamp("n1");
    field.handlers = prevent;
    env.document.body.append(field);
    expect(press("x")).toEqual({ ok: true });
    expect(field.value).toBe("");
  });

  // A browser follows the link on keydown, and select-all is not a character.
  test("does not stop a link or select-all", () => {
    const link = new FakeEl("a", env.log, { attrs: { href: "#x" } }).stamp("n1");
    link.handlers = prevent;
    env.document.body.append(link);
    pressEnter();
    expect(link.clickCount).toBe(1);
    link.stamp("done");

    const field = new FakeEl("input", env.log, { value: "12345" }).stamp("n1");
    field.handlers = prevent;
    env.document.body.append(field);
    press("ControlOrMeta+a");
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, 5]);
  });

  test("does not click a button", () => {
    const target = button().stamp("n1");
    target.handlers = prevent;
    env.document.body.append(target);
    pressEnter();
    expect(target.clickCount).toBe(0);
  });
});
