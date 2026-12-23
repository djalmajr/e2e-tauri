import { afterEach, beforeEach, expect, test } from "bun:test";
import { parsePressKey, performScript } from "../src/perform.ts";
import {
  FakeEl,
  attachFrameDocument,
  evalInFakeDom,
  installFakeDom,
  makeFakeFrameDocument,
  type FakeDomEnv,
} from "./fake-dom.ts";

/** Actions with no element named: at a point, and keys to what has the focus. */

let env: FakeDomEnv;

beforeEach(() => {
  env = installFakeDom();
});

afterEach(() => {
  env.restore();
});

type Kind = "tap" | "doubleTap" | "secondaryTap" | "hover";

function at(kind: Kind, x: number, y: number): Record<string, unknown> {
  return evalInFakeDom(
    performScript({ refId: "root", action: { kind } as never, point: { x, y } }),
  );
}

function press(key: string): Record<string, unknown> {
  return evalInFakeDom(
    performScript({
      refId: "root",
      action: { kind: "keyboard-press" } as never,
      parsedKey: parsePressKey(key),
    }),
  );
}

function button(x: number, y: number, parent: FakeEl = env.document.body): FakeEl {
  return parent.append(
    new FakeEl("button", env.log, { rect: { x, y, width: 100, height: 40 } }),
  );
}

const sent = (el: FakeEl, type: string) =>
  el.dispatched
    .filter((event) => event.type === type)
    .map((event) => [event.clientX, event.clientY]);

test("a tap at a point goes to what is there, with that position", () => {
  const under = button(100, 100);
  const other = button(300, 100);
  expect(at("tap", 110, 105)).toEqual({ ok: true });
  expect(sent(under, "mousedown")).toEqual([[110, 105]]);
  expect(sent(under, "click")).toEqual([[110, 105]]);
  expect(env.document.activeElement).toBe(under);
  expect(other.dispatched).toEqual([]);
});

test("the other pointer actions keep the position too", () => {
  const under = button(100, 100);
  at("hover", 110, 105);
  expect(sent(under, "mousemove")).toEqual([[110, 105]]);
  expect(under.clickCount).toBe(0);
  at("secondaryTap", 111, 106);
  expect(sent(under, "contextmenu")).toEqual([[111, 106]]);
  expect(under.clickCount).toBe(0);
  at("doubleTap", 112, 107);
  expect(under.clickCount).toBe(2);
  expect(sent(under, "dblclick")).toEqual([[112, 107]]);
});

test("the second tap at a point goes to what the first one put there", () => {
  const first = button(100, 100);
  let second: FakeEl | undefined;
  first.handlers.click = () => {
    second = button(100, 100);
  };
  at("doubleTap", 110, 105);
  expect([first.clickCount, second?.clickCount]).toEqual([1, 1]);
});

test("a point over a frame goes to the element inside it", () => {
  const doc = makeFakeFrameDocument(env.log);
  const frame = new FakeEl("iframe", env.log, {
    rect: { x: 200, y: 50, width: 300, height: 200 },
  });
  env.document.body.append(attachFrameDocument(frame, doc));
  const inside = doc.body.append(
    new FakeEl("button", env.log, {
      ownerDocument: doc,
      rect: { x: 10, y: 20, width: 100, height: 40 },
    }),
  );
  expect(at("tap", 215, 75)).toEqual({ ok: true });
  expect(sent(inside, "click")).toEqual([[15, 25]]);
  expect(sent(frame, "click")).toEqual([]);
});

test("a point that no event can reach is refused", () => {
  env.document.body.append(
    new FakeEl("iframe", env.log, { rect: { x: 200, y: 50, width: 300, height: 200 } }),
  );
  expect(at("tap", 215, 75).__e2eError).toBe("UNSUPPORTED_CAPABILITY");
  expect(at("tap", 900, 75).__e2eError).toBe("NOT_ACTIONABLE");
  expect(env.log).toEqual([]);
});

test("Tab from an element it skips goes to the closest in the page", () => {
  const before = [button(0, 0), button(0, 50)];
  const dialog = env.document.body.append(new FakeEl("div", env.log, { tabIndex: -1 }));
  const inside = [button(0, 100, dialog), button(0, 150, dialog)];
  button(0, 200);

  dialog.focus();
  expect(press("Tab")).toEqual({ ok: true });
  expect(env.document.activeElement).toBe(inside[0]!);
  dialog.focus();
  expect(press("Shift+Tab")).toEqual({ ok: true });
  expect(env.document.activeElement).toBe(before[1]!);
});

test("with nothing left on that side, Tab from an element it skips starts from the other end", () => {
  const all = [button(0, 0), button(0, 50)];
  const last = env.document.body.append(new FakeEl("div", env.log, { tabIndex: -1 }));
  last.focus();
  expect(press("Tab")).toEqual({ ok: true });
  expect(env.document.activeElement).toBe(all[0]!);
});

for (const nested of [false, true]) {
  test(`Tab stays in ${nested ? "the modal dialog with the focus" : "a modal dialog"}`, () => {
    button(0, 0);
    const parent = nested
      ? env.document.body.append(new FakeEl("dialog", env.log, { tabIndex: -1 }))
      : env.document.body;
    parent.modal = nested;
    if (nested) button(0, 20, parent);
    const dialog = parent.append(new FakeEl("dialog", env.log, { tabIndex: -1 }));
    dialog.modal = true;
    const inside = [button(0, 100, dialog), button(0, 150, dialog)];
    button(0, 200);

    for (const start of [dialog, env.document.body]) {
      for (const [key, target] of [["Tab", inside[0]], ["Shift+Tab", inside[1]]] as const) {
        env.document.activeElement = start;
        expect(press(key)).toEqual({ ok: true });
        expect(env.document.activeElement).toBe(target!);
      }
    }
    expect(press("Tab").__e2eError).toBe("UNSUPPORTED_CAPABILITY");
  });
}

test("of two modal dialogs, Tab stays in the one with the focus, or in the one on top", () => {
  const dialogs = [50, 700].map((y) => {
    const dialog = env.document.body.append(
      new FakeEl("dialog", env.log, { tabIndex: -1, rect: { x: 0, y, width: 200, height: 100 } }),
    );
    dialog.modal = true;
    return { dialog, inside: button(0, y, dialog) };
  });
  for (const { dialog, inside } of dialogs) {
    dialog.focus();
    press("Tab");
    expect(env.document.activeElement).toBe(inside);
  }
  // The pointer reaches only the first: the other is out of the window.
  env.document.activeElement = env.document.body;
  press("Tab");
  expect(env.document.activeElement).toBe(dialogs[0]!.inside);
});

test("with nothing focused, Tab stays in a modal dialog that lets the pointer through", () => {
  // The first is out of the window, and what is at the center of the last is the page.
  const [, dialog] = [700, 50].map((y) => {
    const modal = env.document.body.append(
      new FakeEl("dialog", env.log, { rect: { x: 0, y, width: 200, height: 100 } }),
    );
    modal.modal = true;
    return modal;
  });
  const inside = [button(500, 0, dialog), button(500, 50, dialog)];
  button(50, 80);
  for (const [key, target] of [["Tab", inside[0]], ["Shift+Tab", inside[1]]] as const) {
    env.document.activeElement = env.document.body;
    expect(press(key)).toEqual({ ok: true });
    expect(env.document.activeElement).toBe(target!);
  }
});

test("the focus action reaches an element in a shadow root", () => {
  const host = env.document.body.append(new FakeEl("div", env.log));
  const inner = host.appendToShadow(new FakeEl("button", env.log)).stamp("n1");
  const result = evalInFakeDom(performScript({ refId: "n1", action: { kind: "focus" } }));
  expect(result).toEqual({ ok: true });
  expect(host.shadowRoot?.activeElement).toBe(inner);
});

test("a modal dialog in a frame leaves the page around it in reach", () => {
  const doc = makeFakeFrameDocument(env.log);
  const frame = env.document.body.append(attachFrameDocument(new FakeEl("iframe", env.log), doc));
  const dialog = doc.body.append(new FakeEl("dialog", env.log, { ownerDocument: doc }));
  dialog.modal = true;
  const outside = button(0, 0);
  env.document.activeElement = env.document.body;
  press("Shift+Tab");
  expect(env.document.activeElement).toBe(outside);
});

test("keys go to what has the focus inside a shadow root", () => {
  const host = env.document.body.append(new FakeEl("div", env.log));
  const [first, second] = ["button", "button"].map((tag) => host.appendToShadow(new FakeEl(tag, env.log)));
  first!.focus();
  expect(env.document.activeElement).toBe(host);
  press("Enter");
  expect(first!.clickCount).toBe(1);
  expect(press("Tab")).toEqual({ ok: true });
  expect(host.shadowRoot?.activeElement).toBe(second!);
});

test("a tap at the text of a disabled button does not click it", () => {
  const disabled = button(100, 100);
  disabled.disabled = true;
  const label = disabled.append(
    new FakeEl("span", env.log, { rect: { x: 110, y: 110, width: 50, height: 20 } }),
  );
  at("tap", 115, 115);
  expect([sent(label, "click"), sent(disabled, "click")]).toEqual([[], []]);
});

test("with nothing focused, Tab starts at the first and Shift+Tab at the last", () => {
  const plain = [button(0, 0), button(0, 50)];
  const first = env.document.body.append(new FakeEl("button", env.log, { tabIndex: 1 }));
  env.document.activeElement = env.document.body;
  press("Tab");
  expect(env.document.activeElement).toBe(first);
  env.document.activeElement = env.document.body;
  press("Shift+Tab");
  expect(env.document.activeElement).toBe(plain[1]!);
});
