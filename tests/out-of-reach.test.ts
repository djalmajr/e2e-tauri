/**
 * An element that is `inert`, or behind an open modal dialog: a person cannot
 * use it, so an action waits for it, and then fails. What can be reached here
 * was measured with a real pointer and the focus in WebKit and Chromium.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { EngineError } from "e2e/engine";
import { tauri } from "../src/index.ts";
import { parsePressKey, performScript } from "../src/perform.ts";
import {
  FakeEl,
  attachFrameDocument,
  evalInFakeDom,
  installFakeDom,
  makeFakeFrameDocument,
  serveFakePage,
  type FakeDocumentLike,
  type FakeDomEnv,
} from "./fake-dom.ts";

const INERT = { ok: true, unreachable: "is inside an inert subtree" };
const BEHIND = { ok: true, unreachable: "is behind an open modal dialog" };
const FULL = { ok: true, unreachable: "is behind an element in fullscreen" };
const DISABLED = { ok: true, unreachable: "is disabled" };
const READ_ONLY = { ok: true, unreachable: "is read-only" };
const DONE = { ok: true };

type Answer = Record<string, unknown>;
type Extra = Record<string, unknown>;
const ACTIONS: Extra[] = [
  { kind: "tap" },
  { kind: "doubleTap" },
  { kind: "secondaryTap" },
  { kind: "hover" },
  { kind: "focus" },
  { kind: "fill", value: "new" },
  { kind: "clear" },
  { kind: "press", key: "x" },
];

describe("in the page", () => {
  let env: FakeDomEnv;
  beforeEach(() => {
    env = installFakeDom();
  });
  afterEach(() => {
    env.restore();
  });

  function add(tag: string, parent: FakeEl = env.document.body, extra: Extra = {}, y = 0): FakeEl {
    const el = new FakeEl(tag, env.log, {
      ownerDocument: parent.ownerDocument as FakeDocumentLike,
      rect: { x: 0, y, width: 100, height: 40 },
    });
    return parent.append(Object.assign(el, extra));
  }
  const modal = (parent?: FakeEl, y = 0) => add("dialog", parent, { modal: true }, y);
  function frameIn(parent: FakeEl = env.document.body, extra: Extra = {}) {
    const doc = makeFakeFrameDocument(env.log);
    const frame = attachFrameDocument(add("iframe", parent, extra), doc);
    return { frame, body: doc.body, doc };
  }

  let stamps = 0;
  function act(el: FakeEl, action: Extra): Answer {
    const refId = `n${++stamps}`;
    el.stamp(refId);
    const key = action.kind === "press" ? { parsedKey: parsePressKey(String(action.key)) } : {};
    return evalInFakeDom(performScript({ refId, action: action as never, ...key }));
  }
  const focus = (el: FakeEl) => act(el, { kind: "focus" });
  const hover = (el: FakeEl) => act(el, { kind: "hover" });

  for (const action of ACTIONS) {
    test(`${action.kind} sends nothing until the element can be reached`, () => {
      const box = add("div");
      // Out of the window, so that a pointer would scroll to it.
      const el = add("input", box, { value: "old", selectionStart: 3, selectionEnd: 3 }, 900);
      const dialog = add("dialog");
      const had = add("button", dialog);
      had.focus();
      const outcome = () => [env.log, el.scrollIntoViewCalls, el.focusCalls, el.value, env.document.activeElement === had];
      const nothing = [[], [], [], "old", true];

      box.inert = true;
      expect(act(el, action)).toEqual(INERT);
      expect(outcome()).toEqual(nothing);

      box.inert = false;
      dialog.modal = true;
      expect(act(el, action)).toEqual(BEHIND);
      expect(outcome()).toEqual(nothing);

      dialog.modal = false;
      expect(act(el, action).unreachable).toBeUndefined();
      expect(outcome()).not.toEqual(nothing);
    });
  }

  test("what contains the dialog can be reached, and Escape on <body> closes it", () => {
    const main = add("main");
    const aside = add("aside");
    const dialog = modal(main);
    for (const el of [main, env.document.body, env.document.documentElement, dialog]) {
      expect(hover(el)).toEqual(DONE);
    }
    expect(hover(aside)).toEqual(BEHIND);
    let closed = 0;
    Object.assign(dialog, { close: () => closed++ });
    expect(act(env.document.body, { kind: "press", key: "Escape" })).toEqual(DONE);
    expect(closed).toBe(1);
  });

  test("a modal dialog is out of the inertness around it, and not of its own", () => {
    const around = add("div", undefined, { inert: true });
    const dialog = modal(around);
    const part = add("div", dialog);
    const el = add("button", part);
    expect(focus(el)).toEqual(DONE);
    expect(focus(add("button", around))).toEqual(INERT);
    part.inert = true;
    expect(focus(el)).toEqual(INERT);
    part.inert = false;
    dialog.inert = true;
    expect(focus(el)).toEqual(INERT);
    dialog.inert = false;
    // Opened with show(), it is a part of the page as any other.
    dialog.modal = false;
    expect(focus(el)).toEqual(INERT);
  });

  test("Tab goes on in a dialog whose place in the page is inert", () => {
    const dialog = modal(add("div", undefined, { inert: true }));
    const [first, second] = [add("button", dialog), add("button", dialog)];
    first.focus();
    expect(act(first, { kind: "press", key: "Tab" })).toEqual(DONE);
    expect(env.document.activeElement).toBe(second);
  });

  test("of two dialogs, only the one that opened last can be reached, wherever it is in the page", () => {
    const [first, last] = [modal(), modal()].map((dialog) => add("button", dialog)) as [FakeEl, FakeEl];
    for (const [upper, lower] of [[first, last], [last, first]] as const) {
      // A dialog takes the focus as it opens.
      env.document.activeElement = upper;
      expect([hover(upper), hover(lower)]).toEqual([DONE, BEHIND]);
    }
  });

  test("with the focus nowhere, the dialog on top is the one that the pointer reaches", () => {
    const upper = modal(undefined, 50);
    // Out of the window, and the last of the page.
    const lower = modal(undefined, 700);
    env.document.activeElement = env.document.body;
    expect(hover(add("button", upper, {}, 50))).toEqual(DONE);
    expect(hover(add("button", lower, {}, 700))).toEqual(BEHIND);
  });

  test("a dialog opened from inside another leaves the rest of that one behind", () => {
    const lower = modal();
    const before = add("button", lower);
    const upper = modal(add("div", lower, { inert: true }));
    const inside = add("button", upper);
    inside.focus();
    expect(focus(inside)).toEqual(DONE);
    expect(focus(before)).toEqual(BEHIND);
  });

  test("a frame is as reachable as its place in the page", () => {
    const { body, frame } = frameIn();
    const el = add("button", body);
    const dialog = modal();
    expect(focus(el)).toEqual(BEHIND);
    // Neither does a dialog in the frame get out of what is around the frame.
    const own = modal(body);
    const inOwn = add("button", own);
    expect(focus(inOwn)).toEqual(BEHIND);
    dialog.modal = false;
    expect(focus(inOwn)).toEqual(DONE);
    expect(focus(el)).toEqual(BEHIND);
    frame.inert = true;
    expect(focus(inOwn)).toEqual(INERT);

    const within = frameIn(modal());
    expect(focus(add("button", within.body))).toEqual(DONE);
  });

  test("a dialog in a frame leaves the page around it in reach", () => {
    const { body, doc } = frameIn();
    const [lower, upper] = [modal(body), modal(body)].map((dialog) => add("button", dialog)) as [FakeEl, FakeEl];
    doc.activeElement = lower;
    expect(hover(add("button"))).toEqual(DONE);
    // Each document has its own focus, whichever has that of the page.
    env.document.activeElement = env.document.body;
    expect([hover(lower), hover(upper)]).toEqual([DONE, BEHIND]);
  });

  test("a dialog in a frame does not hide the one of the page that the frame is in", () => {
    const outside = add("button");
    const { body, frame, doc } = frameIn(modal());
    const inside = add("button", modal(body));
    doc.activeElement = inside;
    env.document.activeElement = frame;
    expect([hover(inside), hover(outside)]).toEqual([DONE, BEHIND]);
  });

  test("a popover outside the dialog is behind it", () => {
    const popover = add("div", undefined, { popover: "auto", popoverOpen: true });
    const dialog = modal();
    expect(hover(add("button", popover))).toEqual(BEHIND);
    expect(hover(add("button", add("div", dialog, { popover: "auto", popoverOpen: true })))).toEqual(DONE);
  });

  test("a component is where it is shown: in its slot, and in the page of its host", () => {
    const host = add("x-dialog");
    const dialog = host.appendToShadow(new FakeEl("dialog", env.log));
    dialog.modal = true;
    const slot = add("slot", dialog);
    const slotted = add("button", host);
    slotted.assignedSlot = slot;
    expect(focus(slotted)).toEqual(DONE);
    expect(focus(add("button", host))).toEqual(BEHIND);
    dialog.modal = false;
    slot.inert = true;
    expect(focus(slotted)).toEqual(INERT);
    slot.inert = false;
    host.inert = true;
    expect(focus(add("button", dialog))).toEqual(INERT);
  });

  test("what only looks like one of these does not stop an action", () => {
    const el = add("button");
    add("dialog", undefined, { open: true });
    // ':modal' matches an element in fullscreen too.
    add("div", undefined, { modal: true });
    expect(focus(el)).toEqual(DONE);
    // A library that makes the rest of the page inert.
    add("main", undefined, { inert: true });
    const role = add("div");
    role.setAttribute("role", "dialog");
    expect(focus(add("button", role))).toEqual(DONE);
    // The attribute does nothing on an SVG, which has no such property.
    const svg = add("svg");
    svg.setAttribute("inert", "");
    expect(focus(add("button", svg))).toEqual(DONE);
  });

  test("a webview that does not know :modal stops nothing", () => {
    const dialog = modal();
    dialog.matches = (selector) => {
      throw new SyntaxError(selector);
    };
    expect(focus(add("button"))).toEqual(DONE);
  });

  test("press on an active option asks about the field that hears the keys", () => {
    const dialog = modal();
    const option = add("div");
    option.setAttribute("id", "row");
    option.setAttribute("role", "option");
    const owner = add("input", dialog);
    owner.setAttribute("aria-activedescendant", "row");
    const press = () => act(option, { kind: "press", key: "ArrowDown" });
    expect(press()).toEqual(DONE);
    expect(owner.dispatched.map(({ type }) => type)).toContain("keydown");
    const { length } = env.log;
    owner.inert = true;
    expect(press()).toEqual(INERT);
    expect(env.log.length).toBe(length);
  });

  test("what is around an element in fullscreen cannot be reached, and what is in it can", () => {
    const main = add("main");
    const full = add("section", main);
    const inside = add("button", full);
    const popover = add("div", full, { popoverOpen: true });
    const outside = add("div", undefined, { popoverOpen: true });
    const beside = add("input", main);
    full.enterFullscreen();
    for (const action of ACTIONS) expect([action, act(beside, action)]).toEqual([action, FULL]);
    expect(env.log).toEqual([]);
    expect(hover(add("button", outside))).toEqual(FULL);
    for (const el of [inside, add("button", popover), full]) expect(hover(el)).toEqual(DONE);
  });

  test("what contains the element in fullscreen can be reached, and gets the keys", () => {
    const main = add("main");
    add("section", main).enterFullscreen();
    for (const el of [main, env.document.body, env.document.documentElement]) expect(hover(el)).toEqual(DONE);
    expect(act(env.document.body, { kind: "press", key: "Escape" })).toEqual(DONE);
    expect(env.document.body.dispatched.map(({ type }) => type)).toContain("keydown");
  });

  test("<html> or <body> in fullscreen leaves everything in reach", () => {
    const el = add("button");
    env.document.body.enterFullscreen();
    expect(hover(el)).toEqual(DONE);
    env.document.body.fullscreen = false;
    env.document.documentElement.enterFullscreen();
    expect(hover(el)).toEqual(DONE);
  });

  test("a dialog over what is in fullscreen can be reached, and only that", () => {
    const outside = add("button");
    const full = add("section");
    const inside = add("button", full);
    full.enterFullscreen();
    for (const parent of [full, env.document.body]) {
      const dialog = modal(parent);
      expect([hover(add("button", dialog)), hover(inside), hover(outside)]).toEqual([DONE, BEHIND, BEHIND]);
      dialog.modal = false;
    }
    expect([hover(inside), hover(outside)]).toEqual([DONE, FULL]);
  });

  test("fullscreen from inside the open dialog leaves the rest of the dialog in reach", () => {
    const outside = add("button");
    const dialog = modal();
    const rest = add("button", dialog);
    const full = add("section", dialog);
    full.enterFullscreen();
    expect([hover(add("button", full)), hover(rest), hover(outside)]).toEqual([DONE, DONE, BEHIND]);
  });

  test("where fullscreen is drawn over an open dialog, as in WebKit, both can be reached", () => {
    const outside = add("button");
    const inDialog = add("button", modal());
    const full = add("section");
    const inside = add("button", full);
    full.enterFullscreen();
    expect([hover(inside), hover(inDialog), hover(outside)]).toEqual([DONE, DONE, BEHIND]);
  });

  test("one in fullscreen under another can still be reached", () => {
    const [first, other] = [add("section"), add("section")];
    const inFirst = add("button", first);
    first.enterFullscreen();
    other.enterFullscreen();
    expect([hover(inFirst), hover(add("button", other)), hover(add("button"))]).toEqual([DONE, DONE, FULL]);
  });

  test("fullscreen in a shadow root, with what its slot shows", () => {
    const outside = add("button");
    const host = add("x-player");
    const full = host.appendToShadow(new FakeEl("section", env.log));
    const beside = host.appendToShadow(new FakeEl("button", env.log));
    const slotted = add("button", host);
    slotted.assignedSlot = add("slot", full);
    full.enterFullscreen();
    // WebKit says it of the host too.
    for (const isHostToo of [false, true]) {
      host.fullscreen = isHostToo;
      expect([hover(add("button", full)), hover(slotted), hover(host)]).toEqual([DONE, DONE, DONE]);
      expect([hover(beside), hover(outside), hover(add("button", host))]).toEqual([FULL, FULL, FULL]);
    }
  });

  test("fullscreen in a frame, for the rest of the frame and the page around it", () => {
    const outside = add("button");
    const { body, frame } = frameIn();
    const beside = add("button", body);
    const full = add("section", body);
    const inside = add("button", full);
    full.enterFullscreen();
    expect([hover(inside), hover(frame), hover(beside), hover(outside)]).toEqual([DONE, DONE, FULL, FULL]);
  });

  test("what is in fullscreen is out of the inertness around it, and not of its own", () => {
    const around = add("div", undefined, { inert: true });
    const full = add("section", around);
    const part = add("div", full);
    const el = add("button", part);
    expect(hover(el)).toEqual(INERT);
    full.enterFullscreen();
    expect(hover(el)).toEqual(DONE);
    expect(hover(add("button", around))).toEqual(INERT);
    part.inert = true;
    expect(hover(el)).toEqual(INERT);
    part.inert = false;
    full.inert = true;
    expect(hover(el)).toEqual(INERT);
  });

  test("a frame in fullscreen is out of the inertness around it, with all it holds", () => {
    const around = add("div", undefined, { inert: true });
    const { body, frame } = frameIn(around);
    const el = add("button", body);
    expect(hover(el)).toEqual(INERT);
    frame.enterFullscreen();
    expect([hover(el), hover(add("button", around))]).toEqual([DONE, INERT]);
    body.inert = true;
    expect(hover(el)).toEqual(INERT);
  });

  test("an element that only the older selector finds is in fullscreen", () => {
    const outside = add("button");
    const full = add("section");
    full.enterFullscreen();
    full.matches = (selector) => {
      if (selector === ":-webkit-full-screen") return true;
      throw new SyntaxError(selector);
    };
    expect([hover(add("button", full)), hover(outside)]).toEqual([DONE, FULL]);
  });

  test("fullscreen that takes no pointer is over the page all the same", () => {
    const outside = add("button");
    const full = add("section", undefined, { pointerEvents: "none" });
    full.enterFullscreen();
    expect([hover(add("button", full)), hover(outside)]).toEqual([DONE, FULL]);
  });

  test("with the name of the property taken, inertness counts as without fullscreen", () => {
    const full = add("section", add("div", undefined, { inert: true }));
    full.enterFullscreen();
    Object.assign(env.document, { fullscreenElement: add("form") });
    expect(hover(add("button", full))).toEqual(INERT);
  });

  test("the older name of the property counts, and a page that took the name breaks nothing", () => {
    const el = add("button");
    const full = add("section", undefined, { fullscreen: true });
    const page = env.document as unknown as Record<string, unknown>;
    page.webkitFullscreenElement = full;
    expect(hover(el)).toEqual(FULL);
    // A form with that name, a value of the page, and a frame of another origin.
    const foreign = new Proxy({}, {
      get() {
        throw new Error("another origin");
      },
    });
    for (const taken of [add("form"), "yes", { matches: 1 }, foreign]) {
      page.fullscreenElement = taken;
      expect(hover(el)).toEqual(DONE);
    }
    // Taken out of the page, there is none.
    page.fullscreenElement = page.webkitFullscreenElement = null;
    expect(hover(el)).toEqual(DONE);
  });

  test("the focus in a frame of another origin breaks nothing", () => {
    const frame = add("iframe");
    Object.defineProperty(frame, "contentDocument", {
      get() {
        throw new Error("another origin");
      },
    });
    env.document.activeElement = frame;
    const el = add("button");
    add("section").enterFullscreen();
    expect(hover(el)).toEqual(FULL);
    modal(undefined, 700);
    expect(hover(add("button", modal(undefined, 50), {}, 50))).toEqual(DONE);
  });

  test("the dialog on top is found by what it holds when its middle is no part of it", () => {
    const upper = modal(undefined, 700);
    const panel = add("div", upper, {}, 50);
    const component = add("x-panel", upper, {}, 700);
    const lower = add("button", modal(undefined, 700), {}, 700);
    env.document.activeElement = env.document.body;
    expect([hover(panel), hover(lower)]).toEqual([DONE, BEHIND]);
    // Also in the shadow root of a component.
    panel.pointerEvents = "none";
    component.appendToShadow(new FakeEl("div", env.log, { rect: { x: 0, y: 100, width: 100, height: 40 } }));
    expect([hover(panel), hover(lower)]).toEqual([DONE, BEHIND]);
  });

  test("the dialog on top is found by what its slot shows", () => {
    const host = add("x-dialog");
    const upper = host.appendToShadow(new FakeEl("dialog", env.log, { rect: { x: 0, y: 700, width: 100, height: 40 } }));
    upper.modal = true;
    // A webview may not know what a slot shows, which is no reason to fail.
    add("slot", upper, {}, 700);
    const slot = add("slot", upper, {}, 700);
    const panel = add("div", host, { assignedSlot: slot }, 50);
    Object.assign(slot, { assignedElements: () => [panel] });
    const lower = add("button", modal(undefined, 700), {}, 700);
    env.document.activeElement = env.document.body;
    expect([hover(panel), hover(lower)]).toEqual([DONE, BEHIND]);
  });

  test("an element of the page can have a property with the name of that of a slot", () => {
    const upper = modal(undefined, 700);
    add("x-list", upper, { assignedElements: ["one", "two"] }, 700);
    const panel = add("div", upper, {}, 50);
    const lower = add("button", modal(undefined, 700), {}, 700);
    env.document.activeElement = env.document.body;
    expect([hover(panel), hover(lower)]).toEqual([DONE, BEHIND]);
  });

  test("where the pointer reaches two dialogs, as in WebKit at times, neither is refused", () => {
    const outside = add("button");
    const upper = modal(undefined, 700);
    const panel = add("div", upper, {}, 50);
    const lower = add("button", modal(undefined, 200), {}, 200);
    env.document.activeElement = env.document.body;
    expect([hover(panel), hover(lower), hover(outside)]).toEqual([DONE, DONE, BEHIND]);
    // With the focus in one, that is the one.
    env.document.activeElement = panel;
    expect([hover(panel), hover(lower)]).toEqual([DONE, BEHIND]);
  });

  test("a dialog that shows another through its middle is asked further", () => {
    const upper = modal(undefined, 200);
    upper.pointerEvents = "none";
    const panel = add("div", upper, { pointerEvents: "auto" }, 50);
    const lower = add("button", modal(undefined, 200), {}, 200);
    env.document.activeElement = env.document.body;
    expect([hover(panel), hover(lower)]).toEqual([DONE, DONE]);
  });

  test("a dialog that is reached at many points counts once", () => {
    const outside = add("button");
    const lower = modal(undefined, 100);
    modal(undefined, 100);
    env.document.activeElement = env.document.body;
    let walks = 0;
    Object.defineProperty(outside, "assignedSlot", { get: () => (walks++, null) });
    expect(hover(outside)).toEqual(BEHIND);
    const alone = walks;
    for (let i = 0; i < 30; i++) add("p", lower, {}, 100);
    walks = 0;
    expect(hover(outside)).toEqual(BEHIND);
    expect(walks).toBe(alone);
  });

  /** How many times an action asks what is at a point. */
  function pointsAsked(el: FakeEl): number {
    let asked = 0;
    const page = env.document.body.ownerDocument!;
    const { elementFromPoint } = page;
    page.elementFromPoint = (x, y) => (asked++, elementFromPoint(x, y));
    hover(el);
    page.elementFromPoint = elementFromPoint;
    return asked;
  }

  test("a dialog that the pointer reaches is asked about nothing more", () => {
    const [first, second] = [modal(undefined, 100), modal(undefined, 200)];
    env.document.activeElement = env.document.body;
    const alone = pointsAsked(second);
    for (const dialog of [first, second]) for (let i = 0; i < 20; i++) add("p", dialog, {}, 700);
    expect(pointsAsked(second)).toBe(alone);
    // Its middle is out of the window: it is asked up to the first that is reached.
    const third = modal(undefined, 700);
    add("p", third, {}, 300);
    const before = pointsAsked(second);
    for (let i = 0; i < 20; i++) add("p", third, {}, 300);
    expect(pointsAsked(second)).toBe(before);
  });

  test("a large dialog is asked about a part of what it holds, and one dialog about nothing", () => {
    const dialog = modal(undefined, 700);
    for (let i = 0; i < 300; i++) add("p", dialog, {}, 700);
    env.document.activeElement = env.document.body;
    // An action asks once by itself, whether the element can be touched.
    const alone = pointsAsked(dialog);
    const other = modal(undefined, 700);
    for (let i = 0; i < 300; i++) add("p", other, {}, 700);
    const both = pointsAsked(other);
    expect(alone).toBeLessThan(5);
    expect(both).toBeGreaterThan(50);
    expect(both).toBeLessThan(120);
  });

  test("a disabled element says so, also behind a dialog, and gets nothing", () => {
    modal();
    const el = add("input", undefined, { disabled: true });
    for (const kind of ["tap", "doubleTap", "secondaryTap", "fill", "clear", "press", "focus"]) {
      expect([kind, act(el, { kind, key: "x", value: "new" })]).toEqual([kind, DISABLED]);
    }
    expect(env.log).toEqual([]);
  });

  test("a read-only field says so to fill and clear, and gets nothing", () => {
    for (const tag of ["input", "textarea"]) {
      const el = add(tag, undefined, { readOnly: true, value: "old" });
      for (const kind of ["fill", "clear"]) expect([kind, act(el, { kind, value: "new" })]).toEqual([kind, READ_ONLY]);
      expect([el.value, el.dispatched, el.focusCalls]).toEqual(["old", [], []]);
      // It takes the focus and a tap all the same.
      expect([focus(el), act(el, { kind: "tap" })]).toEqual([DONE, DONE]);
    }
  });

  test("scrolling, a tap at a point and the keys without an element do not ask", () => {
    const el = add("button", add("div", undefined, { inert: true }));
    modal(undefined, 500);
    expect(act(el, { kind: "scrollIntoView" })).toEqual(DONE);
    expect(el.scrollIntoViewCalls.length).toBe(1);
    expect(act(el, { kind: "swipe", direction: "down" })).toEqual(DONE);
    const send = (payload: Extra) =>
      evalInFakeDom<Answer>(performScript({ refId: "root", ...payload } as never));
    expect(send({ action: { kind: "tap" }, point: { x: 5, y: 5 } })).toEqual(DONE);
    expect(el.clickCount).toBe(1);
    env.document.activeElement = el;
    expect(send({ action: { kind: "keyboard-press" }, parsedKey: parsePressKey("Enter") })).toEqual(DONE);
    expect(el.clickCount).toBe(2);
  });
});

describe("the engine", () => {
  const opened: Array<() => unknown> = [];
  afterEach(async () => {
    for (const close of opened.splice(0).reverse()) await close();
  });

  /** An engine on a page that gives these answers to an action, the last one for good. */
  async function pageThatAnswers(...answers: (Answer | "silence")[]) {
    const asked: number[] = [];
    /** Whether each question said to act without another scroll. */
    const forced: boolean[] = [];
    let onAsk = () => {};
    /** How long each answer takes, the last one for good. */
    let delays = [0];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request, self) => (self.upgrade(request) ? undefined : new Response("no")),
      websocket: {
        message(ws, raw) {
          const { id, command, args } = JSON.parse(String(raw));
          const reply = (value: unknown) => {
            const data = command === "execute_js" ? { json: JSON.stringify(value) } : value;
            ws.send(JSON.stringify({ id, success: true, data }));
          };
          if (command === "list_windows") return reply([{ label: "main", title: "Sample App (e2e)" }]);
          if (!String(args?.script).includes('"refId":"n1"')) return reply(true);
          asked.push(performance.now());
          forced.push(args.script.includes('"scrolled":true'));
          const answer = answers.length > 1 ? answers.shift() : answers[0];
          if (answer !== "silence") setTimeout(reply, delays.length > 1 ? delays.shift() : delays[0], answer);
          onAsk();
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
    const run = new AbortController();
    return {
      asked,
      forced,
      answerAfter: (...ms: number[]) => {
        delays = ms;
      },
      cancelOn: (time: number) => {
        onAsk = () => void (asked.length === time && run.abort());
      },
      /** The computer does nothing else for a while, from the wait after that question. */
      stallAfter: (time: number, ms: number) => {
        onAsk = () => {
          if (asked.length === time) setTimeout(() => Bun.sleepSync(ms), 35);
        };
      },
      perform: (action: Extra = { kind: "tap" }, timeoutMs = 5_000) =>
        engine.perform!({ id: "n1", revision: "" }, action as never, { timeoutMs, signal: run.signal } as never),
    };
  }
  const failure = (work: Promise<unknown>) =>
    work.then(
      () => ({ code: "no failure", message: "" }),
      ({ code, message }: EngineError) => ({ code: String(code), message }),
    );

  test("acts once the element can be reached, and only once", async () => {
    const page = await pageThatAnswers(INERT, BEHIND, DONE);
    await page.perform();
    await Bun.sleep(120);
    expect(page.asked.length).toBe(3);
    // Not in a hurry: the page has to go on meanwhile.
    expect(page.asked[2]! - page.asked[0]!).toBeGreaterThan(80);
  });

  test("an action waits until fullscreen ends", async () => {
    const env = installFakeDom();
    try {
      const button = new FakeEl("button", env.log).stamp("n1");
      const full = new FakeEl("section", env.log);
      env.document.body.append(button);
      env.document.body.append(full).enterFullscreen();
      const clicks: number[] = [];
      const server = serveFakePage((script) => {
        if (script.includes('"refId":"n1"') && clicks.push(button.clickCount) === 3) {
          full.fullscreen = false;
          Object.assign(env.document, { fullscreenElement: null });
        }
        return undefined;
      });
      opened.push(() => server.stop(true));
      const engine = tauri({ mode: "attach", bridgePort: server.port!, expectedTitle: "Sample App (e2e)", ready: "true" });
      const signal = new AbortController().signal;
      await engine.init!({ signal, log: () => {} } as never);
      const tap = (timeoutMs: number) =>
        Promise.resolve(engine.perform!({ id: "n1", revision: "" }, { kind: "tap" } as never, { timeoutMs, signal } as never));
      await tap(5_000);
      expect([clicks, button.clickCount]).toEqual([[0, 0, 0], 1]);
      full.enterFullscreen();
      expect(await failure(tap(1_000))).toEqual({
        code: "NOT_ACTIONABLE",
        message: "tap: node n1 is behind an element in fullscreen",
      });
      expect(button.clickCount).toBe(1);
    } finally {
      env.restore();
    }
  });

  test("an action waits for a control that is disabled or read-only for a moment", async () => {
    const env = installFakeDom();
    try {
      const add = (tag: string, extra: Extra = {}) => env.document.body.append(Object.assign(new FakeEl(tag, env.log), extra));
      const owner = add("input");
      owner.setAttribute("aria-activedescendant", "row");
      const row = add("li");
      row.setAttribute("id", "row");
      row.setAttribute("role", "option");
      const [button, field, fixed] = [add("button"), add("input"), add("input", { value: "old" })];
      let asked = 0;
      let free = () => {};
      const server = serveFakePage((script) => {
        if (script.includes('"refId":"n1"') && ++asked === 3) free();
        return undefined;
      });
      opened.push(() => server.stop(true));
      const engine = tauri({ mode: "attach", bridgePort: server.port!, expectedTitle: "Sample App (e2e)", ready: "true" });
      const signal = new AbortController().signal;
      await engine.init!({ signal, log: () => {} } as never);
      const act = (action: Extra, timeoutMs: number) =>
        failure(Promise.resolve(engine.perform!({ id: "n1", revision: "" }, action as never, { timeoutMs, signal } as never)));
      for (const [el, locked, how, action, why, isDone] of [
        [button, button, "disabled", { kind: "tap" }, "is disabled", () => button.clickCount === 1],
        [field, field, "disabled", { kind: "fill", value: "new" }, "is disabled", () => field.value === "new"],
        [fixed, fixed, "readOnly", { kind: "fill", value: "new" }, "is read-only", () => fixed.value === "new"],
        [fixed, fixed, "readOnly", { kind: "clear" }, "is read-only", () => fixed.value === ""],
        [row, owner, "disabled", { kind: "press", key: "x" }, "gets its keys from an element that is disabled", () => owner.value === "x"],
      ] as const) {
        el.stamp("n1");
        const lock = (isLocked: boolean) => Object.assign(locked, { [how]: isLocked });
        lock(true);
        free = () => {};
        expect(await act(action, 400)).toEqual({ code: "NOT_ACTIONABLE", message: `${action.kind}: node n1 ${why}` });
        expect([action.kind, isDone()]).toEqual([action.kind, false]);
        asked = 0;
        free = () => lock(false);
        expect(await act(action, 5_000)).toMatchObject({ code: "no failure" });
        expect([action.kind, asked, isDone()]).toEqual([action.kind, 3, true]);
        el.stamp("gone");
      }
    } finally {
      env.restore();
    }
  });

  test("fails when the time is over, and says why", async () => {
    await Promise.all(ACTIONS.map(async (action, index) => {
      const answer = index % 2 ? INERT : BEHIND;
      const page = await pageThatAnswers(answer);
      const started = performance.now();
      expect(await failure(page.perform(action, 1_500))).toEqual({
        code: "NOT_ACTIONABLE",
        message: `${action.kind}: node n1 ${answer.unreachable}`,
      });
      expect(performance.now() - started).toBeGreaterThan(1_000);
      expect(page.asked.at(-1)! - started).toBeLessThan(1_500);
      const { length } = page.asked;
      expect(length).toBeGreaterThan(1);
      await Bun.sleep(120);
      expect(page.asked.length).toBe(length);
    }));
  });

  test("says the last reason, and not the first", async () => {
    const page = await pageThatAnswers(INERT, BEHIND);
    expect((await failure(page.perform(undefined, 1_500))).message).toContain("behind an open modal dialog");
  });

  test("says the reason when the computer stops during the wait", async () => {
    const page = await pageThatAnswers(BEHIND);
    page.stallAfter(2, 1_500);
    expect(await failure(page.perform(undefined, 1_000))).toEqual({
      code: "NOT_ACTIONABLE",
      message: "tap: node n1 is behind an open modal dialog",
    });
    expect(page.asked.length).toBe(2);
  });

  test("asks nothing more when the computer leaves too little time for an answer", async () => {
    const page = await pageThatAnswers(BEHIND, BEHIND, "silence");
    // The wait then ends about 100 ms before the time does.
    page.stallAfter(2, 800);
    expect(await failure(page.perform(undefined, 1_000))).toEqual({
      code: "NOT_ACTIONABLE",
      message: "tap: node n1 is behind an open modal dialog",
    });
    expect(page.asked.length).toBe(2);
  });

  test("a wait does not take the place of a scroll", async () => {
    const scrolled = { ok: true, scrolled: true };
    const page = await pageThatAnswers(INERT, INERT, INERT, INERT, scrolled, BEHIND, DONE);
    await page.perform();
    expect(page.forced).toEqual(Array(7).fill(false));
  });

  test("a page that is slow to answer is not asked without time for it", async () => {
    const page = await pageThatAnswers(INERT);
    page.answerAfter(400);
    // The sixth question would have 300 ms.
    expect((await failure(page.perform(undefined, 2_550))).code).toBe("NOT_ACTIONABLE");
    expect(page.asked.length).toBeGreaterThan(1);
  });

  test("a page may take twice as long as before to answer", async () => {
    const page = await pageThatAnswers(INERT);
    page.answerAfter(300, 300, 300, 500);
    // The fourth question would have 350 ms.
    expect((await failure(page.perform(undefined, 1_400))).code).toBe("NOT_ACTIONABLE");
  });

  test("an action with little time waits for its element too", async () => {
    const codes: string[] = [];
    // A computer that stops for 100 ms takes all the time that there is.
    for (let i = 0; i < 5 && !codes.includes("no failure"); i++) {
      const page = await pageThatAnswers(INERT, DONE);
      codes.push((await failure(page.perform(undefined, 240))).code);
    }
    expect(codes).toContain("no failure");
  });

  test("a question without an answer may have been the action", async () => {
    const page = await pageThatAnswers(BEHIND, INERT, "silence");
    const { code, message } = await failure(page.perform(undefined, 1_000));
    expect(code).toBe("ACTION_MAY_HAVE_COMMITTED");
    expect(message).toStartWith("tauri page script timed out; the action may already have reached the app: ");
    expect(message).toEndWith(` (the last answer: node n1 ${INERT.unreachable})`);
  });

  test("a question without an answer has no reason of before, once the element was reached", async () => {
    for (const answers of [[], [INERT, { ok: true, scrolled: true }]]) {
      const page = await pageThatAnswers(...answers, "silence");
      const { code, message } = await failure(page.perform(undefined, 1_000));
      expect(code).toBe("ACTION_MAY_HAVE_COMMITTED");
      expect(message).not.toContain("the last answer");
    }
  });

  test("a question after a wait has only what is left of the time", async () => {
    const page = await pageThatAnswers(...Array(18).fill(INERT), "silence");
    const started = performance.now();
    expect((await failure(page.perform(undefined, 2_000))).code).toBe("ACTION_MAY_HAVE_COMMITTED");
    expect(performance.now() - started).toBeLessThan(2_700);
  });

  test("asks nothing more once the test is cancelled", async () => {
    const page = await pageThatAnswers(INERT);
    page.cancelOn(2);
    const started = performance.now();
    expect((await failure(page.perform())).code).toBe("CANCELLED");
    expect(performance.now() - started).toBeLessThan(2_000);
    await Bun.sleep(120);
    expect(page.asked.length).toBe(2);
  });
});
