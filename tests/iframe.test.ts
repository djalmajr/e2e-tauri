import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  parsePressKey,
  performScript,
} from "../src/perform.ts";
import { READER_SOURCE } from "../src/reader.ts";
import {
  FakeEl,
  FakeEvent,
  attachFrameDocument,
  evalInFakeDom,
  installFakeDom,
  makeFakeFrameDocument,
  type FakeDocumentLike,
  type FakeDomEnv,
  type FakeFrameDocumentLike,
} from "./fake-dom.ts";

/**
 * Iframe fidelity: a same-origin frame
 * (an embedded editor) is read into the semantic tree under its
 * `iframe` boundary node with refs `perform` can act on; a frame whose
 * document is not accessible (cross-origin `app-preview://`, or
 * sandboxed without `allow-same-origin`) is exposed as a named
 * boundary node carrying an explicit not-readable marker — never
 * skipped into an apparently empty pane.
 *
 * Also covered: reader context must
 * thread through non-interesting wrappers; host inert/visibility must
 * propagate into frame contents; fake frame documents carry their own
 * window and execCommand so own-realm dispatch is actually proven.
 */

let env: FakeDomEnv;

beforeEach(() => {
  env = installFakeDom();
});

afterEach(() => {
  env.restore();
});

interface ReaderNode {
  ref: { id: string };
  role?: string;
  name?: string;
  text?: string;
  rect?: { x: number; y: number; width: number; height: number };
  attributes?: Record<string, string>;
  children?: ReaderNode[];
  states?: Record<string, unknown>;
}

function readTree(): ReaderNode[] {
  return evalInFakeDom<{ nodes: ReaderNode[] }>(
    `${READER_SOURCE}({nodeCap: 800})`,
  ).nodes;
}

function findAll(
  nodes: ReaderNode[],
  pred: (n: ReaderNode) => boolean,
): ReaderNode[] {
  const out: ReaderNode[] = [];
  const walk = (ns: ReaderNode[] | undefined) => {
    for (const n of ns ?? []) {
      if (pred(n)) out.push(n);
      walk(n.children);
    }
  };
  walk(nodes);
  return out;
}

function makeFrameDoc(title = "Guest"): FakeFrameDocumentLike {
  return makeFakeFrameDocument(env.log, title);
}

/** Create the host iframe element for `doc`, link it both ways
 *  (`contentDocument` / `defaultView.frameElement`), append to `parent`. */
function guestFrame(
  doc: FakeFrameDocumentLike,
  parent: FakeEl,
  options: {
    attrs?: Record<string, string>;
    rect?: { x: number; y: number; width: number; height: number };
    display?: string;
    visibility?: string;
    opacity?: string;
    inert?: boolean;
    ownerDocument?: FakeDocumentLike;
  } = {},
): FakeEl {
  const frame = new FakeEl("iframe", env.log, {
    ...options,
    attrs: options.attrs ?? { title: "Guest" },
  });
  attachFrameDocument(frame, doc);
  parent.append(frame);
  return frame;
}

function frameButton(
  doc: FakeDocumentLike,
  text: string,
  rect?: { x: number; y: number; width: number; height: number },
): FakeEl {
  const btn = new FakeEl("button", env.log, { ownerDocument: doc, rect });
  btn.appendText(text);
  doc.body.append(btn);
  return btn;
}

function pressOn(refId: string, key: string): Record<string, unknown> {
  return evalInFakeDom<Record<string, unknown>>(
    performScript({
      refId,
      action: { kind: "press", key } as never,
      parsedKey: parsePressKey(key),
    }),
  );
}

describe("reader: same-origin iframe is read into the tree", () => {
  test("guest controls appear under the iframe node, rect offset into the host viewport", () => {
    const guest = makeFrameDoc("Embedded");
    frameButton(guest, "Draw", { x: 5, y: 7, width: 40, height: 20 });
    guestFrame(guest, env.document.body, {
      attrs: { title: "Embedded editor", src: "/embedded/index.html" },
      rect: { x: 100, y: 50, width: 800, height: 600 },
    });

    const [node] = readTree().filter((n) => n.role === "iframe");
    expect(node?.name).toBe("Embedded editor");
    expect(node?.attributes?.src).toBe("/embedded/index.html");
    expect(node?.text).toBeUndefined();
    const btn = node?.children?.find((c) => c.role === "button");
    expect(btn?.name).toBe("Draw");
    expect(btn?.rect).toEqual({ x: 105, y: 57, width: 40, height: 20 });
  });

  test("a ref read inside the frame is actionable by perform (tap)", () => {
    const guest = makeFrameDoc();
    const btn = frameButton(guest, "Draw");
    guestFrame(guest, env.document.body);

    const frameNode = readTree().find((n) => n.role === "iframe");
    const btnNode = frameNode?.children?.find((c) => c.role === "button");
    expect(btnNode).toBeDefined();
    const result = evalInFakeDom<Record<string, unknown>>(
      performScript({ refId: btnNode!.ref.id, action: { kind: "tap" } }),
    );
    expect(result).toEqual({ ok: true });
    expect(btn.clickCount).toBe(1);
  });

  // Mutation captured: the position in the host page, where the frame starts.
  test("a tap inside the frame carries the position in the frame's document", () => {
    const guest = makeFrameDoc();
    const btn = frameButton(guest, "Draw", { x: 5, y: 7, width: 40, height: 20 });
    btn.stamp("n77");
    guestFrame(guest, env.document.body, {
      rect: { x: 100, y: 50, width: 800, height: 600 },
    });
    evalInFakeDom(performScript({ refId: "n77", action: { kind: "tap" } }));
    const click = btn.dispatched.at(-1);
    expect([click?.type, click?.clientX, click?.clientY]).toEqual(["click", 25, 17]);
    expect(click?.view).toBe(guest.defaultView);
    // As in browsers, a click is a PointerEvent.
    expect(click).toBeInstanceOf(guest.defaultView.PointerEvent);
  });

  // Mutation captured: comparing the position inside the frame only.
  test("a scroll that moves only the frame is a scroll too", () => {
    const guest = makeFrameDoc();
    const btn = frameButton(guest, "Draw", { x: 5, y: 7, width: 40, height: 20 });
    const rect = { x: 100, y: 3_000, width: 800, height: 600 };
    guestFrame(guest, env.document.body, { rect });
    btn.stamp("n77").onScrollIntoView = () => {
      rect.y = 0;
    };
    const result = evalInFakeDom<unknown>(
      performScript({ refId: "n77", action: { kind: "tap" } }),
    );
    expect(result).toEqual({ ok: true, scrolled: true });
    expect(btn.dispatched).toEqual([]);
    evalInFakeDom(performScript({ refId: "n77", action: { kind: "tap" } }));
    expect(btn.clickCount).toBe(1);
    expect(btn.scrollIntoViewCalls.length).toBe(1);
  });

  // Mutation captured: the size of the host window as the limit of the frame.
  test("what shows of an element is limited by the frame's own window", () => {
    const guest = makeFrameDoc();
    guest.defaultView.innerWidth = 100;
    guest.defaultView.innerHeight = 40;
    const btn = frameButton(guest, "Draw", { x: 50, y: 20, width: 200, height: 200 });
    btn.stamp("n77");
    guestFrame(guest, env.document.body);
    evalInFakeDom(performScript({ refId: "n77", action: { kind: "tap" } }));
    const click = btn.dispatched.at(-1);
    expect([click?.clientX, click?.clientY]).toEqual([75, 30]);
  });

  // Mutations captured: only the nearest frame, a frame without its border.
  test("frames inside frames, with borders, add up", () => {
    const outer = makeFrameDoc("Outer");
    const outerFrame = guestFrame(outer, env.document.body, {
      rect: { x: 100, y: 50, width: 600, height: 500 },
    });
    const inner = makeFrameDoc("Inner");
    const innerFrame = guestFrame(inner, outer.body, {
      rect: { x: 20, y: 30, width: 300, height: 200 },
      ownerDocument: outer,
    });
    for (const frame of [outerFrame, innerFrame]) {
      frame.clientLeft = 10;
      frame.clientTop = 2;
    }
    const btn = frameButton(inner, "Draw", { x: 5, y: 7, width: 40, height: 20 });
    btn.stamp("n77");
    evalInFakeDom(performScript({ refId: "n77", action: { kind: "hover" } }));
    const at = (el: FakeEl) => {
      const event = el.dispatched.findLast((e) => e.type === "mouseenter");
      return [event?.clientX, event?.clientY];
    };
    expect(at(btn)).toEqual([25, 17]);
    expect(at(innerFrame)).toEqual([55, 49]);
    expect(at(outerFrame)).toEqual([165, 101]);
  });

  // Mutations captured: a frame without its padding or its scale, in the reader
  // or in the pointer events; a scale that leaves out the frames outside.
  test("padding and scale count, for what is read and for the pointer", () => {
    const outer = makeFrameDoc("Outer");
    // Laid out at 600x400 and drawn at half of it.
    const outerFrame = guestFrame(outer, env.document.body, {
      rect: { x: 100, y: 50, width: 300, height: 200 },
    });
    outerFrame.layout = { width: 600, height: 400 };
    outerFrame.padding = 40;
    const inner = makeFrameDoc("Inner");
    const innerFrame = guestFrame(inner, outer.body, {
      rect: { x: 20, y: 30, width: 400, height: 300 },
      ownerDocument: outer,
    });
    innerFrame.padding = 10;
    innerFrame.clientLeft = 2;
    const btn = frameButton(inner, "Draw", { x: 5, y: 7, width: 40, height: 20 });

    // In the outer frame: x 20 + 2 + 10 + 5, y 30 + 10 + 7. On the page, half
    // of that and of the padding, from the corner of the frame.
    const read = findAll(readTree(), (n) => n.name === "Draw")[0];
    expect(read?.rect).toEqual({ x: 139, y: 94, width: 20, height: 10 });

    btn.stamp("n77");
    evalInFakeDom(performScript({ refId: "n77", action: { kind: "hover" } }));
    const at = (el: FakeEl) => {
      const event = el.dispatched.findLast((e) => e.type === "mouseenter");
      return [event?.clientX, event?.clientY];
    };
    expect(at(btn)).toEqual([25, 17]);
    expect(at(innerFrame)).toEqual([57, 57]);
    expect(at(outerFrame)).toEqual([148, 98]);
  });

  // Mutation captured: dividing by the scale as it is.
  test("the pointer has a position in a frame scaled to nothing", () => {
    const guest = makeFrameDoc();
    const btn = frameButton(guest, "Draw", { x: 5, y: 7, width: 40, height: 20 });
    btn.stamp("n77");
    guestFrame(guest, env.document.body, {
      rect: { x: 100, y: 50, width: 0, height: 0 },
    }).layout = { width: 300, height: 200 };
    evalInFakeDom(performScript({ refId: "n77", action: { kind: "hover" } }));
    const event = btn.dispatched.findLast((e) => e.type === "mouseenter");
    expect([event?.clientX, event?.clientY]).toEqual([0, 0]);
  });

  test("the rounding of the layout size is not a scale", () => {
    const guest = makeFrameDoc();
    frameButton(guest, "Draw", { x: 700.2, y: 7, width: 40, height: 20 });
    guestFrame(guest, env.document.body, {
      rect: { x: 0, y: 0, width: 800.49, height: 600 },
    }).layout = { width: 800, height: 600 };
    expect(findAll(readTree(), (n) => n.name === "Draw")[0]?.rect?.x).toBe(700);
  });

  // Mutation captured: a plain floor, since 51.362 + 25 - 51.362 is below 25.
  test("a frame at a fraction of a pixel does not cost the tap a pixel", () => {
    const guest = makeFrameDoc();
    const btn = frameButton(guest, "Draw", { x: 5, y: 7, width: 40, height: 20 });
    btn.stamp("n77");
    guestFrame(guest, env.document.body, {
      rect: { x: 51.362, y: 50, width: 800, height: 600 },
    });
    evalInFakeDom(performScript({ refId: "n77", action: { kind: "tap" } }));
    expect(btn.dispatched.at(-1)?.clientX).toBe(25);
  });

  // Mutation captured: one position for both documents.
  test("a pointer that crosses the frame's edge has a position in each document", () => {
    const outside = new FakeEl("button", env.log, {
      rect: { x: 10, y: 10, width: 20, height: 20 },
    }).stamp("n76");
    env.document.body.append(outside);
    const guest = makeFrameDoc();
    const inside = frameButton(guest, "Draw", { x: 5, y: 7, width: 40, height: 20 });
    inside.stamp("n77");
    const frame = guestFrame(guest, env.document.body, {
      rect: { x: 100, y: 50, width: 800, height: 600 },
    });
    const hover = (refId: string) =>
      evalInFakeDom(performScript({ refId, action: { kind: "hover" } }));
    const at = (el: FakeEl, type: string) => {
      const event = el.dispatched.findLast((e) => e.type === type);
      return [event?.clientX, event?.clientY];
    };
    hover("n76");
    hover("n77");
    expect(at(outside, "mouseleave")).toEqual([125, 67]);
    expect(at(frame, "mouseenter")).toEqual([125, 67]);
    expect(at(inside, "mouseenter")).toEqual([25, 17]);
    hover("n76");
    expect(at(inside, "mouseleave")).toEqual([-80, -30]);
    expect(at(outside, "mouseenter")).toEqual([20, 20]);
  });

  test("press Enter and fill act on elements inside the frame", () => {
    const guest = makeFrameDoc();
    const btn = frameButton(guest, "Save").stamp("n77");
    const input = new FakeEl("input", env.log, {
      attrs: { type: "text" },
      value: "",
      ownerDocument: guest,
    }).stamp("n78");
    guest.body.append(input);
    guestFrame(guest, env.document.body);

    const enter = evalInFakeDom<Record<string, unknown>>(
      performScript({
        refId: "n77",
        action: { kind: "press", key: "Enter" } as never,
        parsedKey: parsePressKey("Enter"),
      }),
    );
    expect(enter).toEqual({ ok: true });
    expect(btn.clickCount).toBe(1);

    const fill = evalInFakeDom<Record<string, unknown>>(
      performScript({
        refId: "n78",
        action: { kind: "fill", value: "hi" } as never,
      }),
    );
    expect(fill).toEqual({ ok: true });
    expect(input.value).toBe("hi");
    expect(guest.activeElement).toBe(input);
  });

  test("keyboard.press reaches the element focused inside the frame", () => {
    const guest = makeFrameDoc();
    const input = new FakeEl("input", env.log, {
      attrs: { type: "text" },
      value: "h",
      ownerDocument: guest,
    });
    input.selectionStart = 1;
    input.selectionEnd = 1;
    guest.body.append(input);
    const frame = guestFrame(guest, env.document.body);
    input.focus();
    // The host document reports the frame element as its active element.
    env.document.activeElement = frame;

    const result = evalInFakeDom<Record<string, unknown>>(
      performScript({
        refId: "root",
        action: { kind: "keyboard-press" } as never,
        parsedKey: parsePressKey("x"),
      }),
    );
    expect(result).toEqual({ ok: true });
    expect(input.value).toBe("hx");
  });

  test("nesting beyond depth 4 stops at an unread boundary, innermost content absent", () => {
    const build = (depthLeft: number): FakeFrameDocumentLike => {
      const doc = makeFrameDoc();
      if (depthLeft === 0) {
        frameButton(doc, "Too deep");
      } else {
        const inner = build(depthLeft - 1);
        guestFrame(inner, doc.body, {
          attrs: { title: `level ${depthLeft}` },
          ownerDocument: doc,
        });
      }
      return doc;
    };
    guestFrame(build(4), env.document.body, { attrs: { title: "outer" } });

    const roles: string[] = [];
    let node = readTree().find((n) => n.role === "iframe");
    while (node?.role === "iframe") {
      roles.push(node.text ?? "");
      node = node.children?.[0];
    }
    expect(roles).toHaveLength(5);
    expect(roles[roles.length - 1]).toBe("(nested frame content not read)");
    expect(node).toBeUndefined();
  });
});

describe("reader: inaccessible iframe is a named, marked boundary (never skipped)", () => {
  test("cross-origin/sandboxed frame (contentDocument null) carries name, src and the not-readable marker", () => {
    const frame = new FakeEl("iframe", env.log, {
      attrs: {
        title: "HTML preview",
        src: "app-preview://token/index.html",
      },
    });
    env.document.body.append(frame);

    const [node] = readTree().filter((n) => n.role === "iframe");
    expect(node).toBeDefined();
    expect(node?.name).toBe("HTML preview");
    expect(node?.attributes?.src).toBe("app-preview://token/index.html");
    expect(node?.text).toBe("(frame content not readable)");
    expect(node?.children).toBeUndefined();
  });

  test("a throwing contentDocument getter is the same not-readable marker, not a crash or a skip", () => {
    const frame = new FakeEl("iframe", env.log, {
      attrs: { title: "Locked frame" },
    });
    Object.defineProperty(frame, "contentDocument", {
      get() {
        throw new Error("Blocked a frame with origin from accessing cross-origin frames.");
      },
      configurable: true,
    });
    env.document.body.append(frame);

    const [node] = readTree().filter((n) => n.role === "iframe");
    expect(node?.name).toBe("Locked frame");
    expect(node?.text).toBe("(frame content not readable)");
  });

  test("an unnamed inaccessible frame still appears, with the marker as its text", () => {
    const frame = new FakeEl("iframe", env.log, {
      attrs: { src: "https://example.invalid/page" },
    });
    env.document.body.append(frame);

    const [node] = readTree().filter((n) => n.role === "iframe");
    expect(node?.role).toBe("iframe");
    expect(node?.name).toBeUndefined();
    expect(node?.text).toBe("(frame content not readable)");
  });

  test("aria-label names the frame over its title attribute", () => {
    const frame = new FakeEl("iframe", env.log, {
      attrs: { "aria-label": "Diagram editor", title: "Guest" },
    });
    env.document.body.append(frame);

    const [node] = readTree().filter((n) => n.role === "iframe");
    expect(node?.name).toBe("Diagram editor");
  });
});

describe("reader context threads through a non-interesting wrapper", () => {
  test("guest button under a generic wrapper keeps its host-offset rect", () => {
    const guest = makeFrameDoc();
    const wrap = new FakeEl("div", env.log);
    const btn = new FakeEl("button", env.log, {
      ownerDocument: guest,
      rect: { x: 5, y: 7, width: 40, height: 20 },
    });
    btn.appendText("Draw");
    wrap.append(btn);
    guest.body.append(wrap);
    guestFrame(guest, env.document.body, {
      rect: { x: 100, y: 50, width: 800, height: 600 },
    });
    const btns = findAll(readTree(), (n) => n.role === "button");
    expect(btns[0]?.rect).toEqual({ x: 105, y: 57, width: 40, height: 20 });
  });

  test("guest input with id under a generic wrapper does not crash label lookup", () => {
    const guest = makeFrameDoc();
    const lab = new FakeEl("label", env.log);
    lab.appendText("Name");
    guest.body.append(lab);
    guest.querySelector = () => lab;
    const wrap = new FakeEl("div", env.log);
    const input = new FakeEl("input", env.log, {
      attrs: { id: "name", type: "text" },
      value: "x",
      ownerDocument: guest,
    });
    wrap.append(input);
    guest.body.append(wrap);
    guestFrame(guest, env.document.body);
    const inputs = findAll(readTree(), (n) => n.role === "textbox");
    expect(inputs[0]?.name).toBe("Name");
  });

  test("guest input with aria-labelledby under a generic wrapper resolves through the guest document", () => {
    const guest = makeFrameDoc();
    const lab = new FakeEl("span", env.log);
    lab.appendText("Guest label");
    guest.body.append(lab);
    guest.getElementById = (id: string) => (id === "glab" ? lab : null);
    const wrap = new FakeEl("div", env.log);
    const input = new FakeEl("input", env.log, {
      attrs: { type: "text", "aria-labelledby": "glab" },
      value: "x",
      ownerDocument: guest,
    });
    wrap.append(input);
    guest.body.append(wrap);
    guestFrame(guest, env.document.body);
    const inputs = findAll(readTree(), (n) => n.role === "textbox");
    expect(inputs[0]?.name).toBe("Guest label");
  });

  test("host input with aria-labelledby under a generic wrapper does not crash", () => {
    const lab = new FakeEl("span", env.log);
    lab.appendText("Host label");
    env.document.body.append(lab);
    (
      env.document as unknown as {
        getElementById: (id: string) => FakeEl | null;
      }
    ).getElementById = (id: string) => (id === "lbl" ? lab : null);
    const wrap = new FakeEl("div", env.log);
    const input = new FakeEl("input", env.log, {
      attrs: { type: "text", "aria-labelledby": "lbl" },
      value: "x",
    });
    wrap.append(input);
    env.document.body.append(wrap);
    const inputs = findAll(readTree(), (n) => n.role === "textbox");
    expect(inputs).toHaveLength(1);
    expect(inputs[0]?.name).toBe("Host label");
  });

  test("nested frame under a generic wrapper in the guest is read, not marked nested-unread", () => {
    const inner = makeFrameDoc();
    const deep = new FakeEl("button", env.log, { ownerDocument: inner });
    deep.appendText("Deep");
    inner.body.append(deep);
    const guest = makeFrameDoc();
    const wrap = new FakeEl("div", env.log);
    guestFrame(inner, wrap, {
      attrs: { title: "inner" },
      ownerDocument: guest,
    });
    guest.body.append(wrap);
    guestFrame(guest, env.document.body, { attrs: { title: "outer" } });
    const btns = findAll(readTree(), (n) => n.role === "button");
    expect(btns.map((b) => b.name)).toContain("Deep");
  });

  test("guest button focused under a generic wrapper reports states.focused", () => {
    const guest = makeFrameDoc();
    const wrap = new FakeEl("div", env.log);
    const btn = new FakeEl("button", env.log, { ownerDocument: guest });
    btn.appendText("Draw");
    wrap.append(btn);
    guest.body.append(wrap);
    guestFrame(guest, env.document.body);
    btn.focus();
    const btns = findAll(readTree(), (n) => n.role === "button");
    expect(btns[0]?.states?.focused).toBe(true);
  });
});

describe("host inert/visibility propagates into frame contents", () => {
  /** Nothing was done yet: the engine asks again. */
  const INERT = { ok: true, unreachable: "is inside an inert subtree" };
  function inertGuestFrame() {
    const guest = makeFrameDoc();
    const btn = new FakeEl("button", env.log, {
      ownerDocument: guest,
    }).stamp("n9");
    btn.appendText("Guest");
    guest.body.append(btn);
    const wrap = new FakeEl("div", env.log, { inert: true });
    guestFrame(guest, wrap);
    env.document.body.append(wrap);
    return { guest, btn, wrap };
  }

  test("focus action refuses a guest button whose frame sits in an inert host subtree", () => {
    const { guest, btn } = inertGuestFrame();
    const result = evalInFakeDom<Record<string, unknown>>(
      performScript({ refId: "n9", action: { kind: "focus" } as never }),
    );
    expect(result).toEqual(INERT);
    expect(btn.focusCalls).toEqual([]);
    expect(guest.activeElement).not.toBe(btn);
  });

  test("focus action refuses when inert is on the iframe element itself", () => {
    const guest = makeFrameDoc();
    const btn = new FakeEl("button", env.log, {
      ownerDocument: guest,
    }).stamp("n9");
    btn.appendText("Guest");
    guest.body.append(btn);
    guestFrame(guest, env.document.body, { inert: true });
    const result = evalInFakeDom<Record<string, unknown>>(
      performScript({ refId: "n9", action: { kind: "focus" } as never }),
    );
    expect(result).toEqual(INERT);
    expect(btn.focusCalls).toEqual([]);
    expect(guest.activeElement).not.toBe(btn);
  });

  test("Tab from the last host dialog button does not escape into an inert-wrapped frame", () => {
    const guest = makeFrameDoc();
    const btn = new FakeEl("button", env.log, { ownerDocument: guest }).stamp("n9");
    btn.appendText("Guest");
    guest.body.append(btn);
    const last = new FakeEl("button", env.log).stamp("n1");
    env.document.body.append(last);
    const wrap = new FakeEl("div", env.log, { inert: true });
    guestFrame(guest, wrap);
    env.document.body.append(wrap);
    const result = pressOn("n1", "Tab");
    expect(result.__e2eError).toBe("UNSUPPORTED_CAPABILITY");
    expect(guest.activeElement).not.toBe(btn);
    expect(env.document.activeElement).toBe(last);
  });

  test("Tab skips inert guest content and lands on the following host button", () => {
    const guest = makeFrameDoc();
    const btn = new FakeEl("button", env.log, { ownerDocument: guest });
    btn.appendText("Guest");
    guest.body.append(btn);
    const first = new FakeEl("button", env.log).stamp("n1");
    env.document.body.append(first);
    const wrap = new FakeEl("div", env.log, { inert: true });
    guestFrame(guest, wrap);
    env.document.body.append(wrap);
    const after = new FakeEl("button", env.log);
    env.document.body.append(after);
    expect(pressOn("n1", "Tab")).toEqual({ ok: true });
    expect(guest.activeElement).not.toBe(btn);
    expect(env.document.activeElement).toBe(after);
  });

  test("Tab does not focus guest content of a display:none iframe", () => {
    const guest = makeFrameDoc();
    const btn = new FakeEl("button", env.log, { ownerDocument: guest });
    btn.appendText("Guest");
    guest.body.append(btn);
    const first = new FakeEl("button", env.log).stamp("n1");
    env.document.body.append(first);
    guestFrame(guest, env.document.body, { display: "none" });
    const result = pressOn("n1", "Tab");
    expect(result.__e2eError).toBe("UNSUPPORTED_CAPABILITY");
    expect(guest.activeElement).not.toBe(btn);
  });

  test("Tab skips guest content of a visibility:hidden iframe to the following host button", () => {
    const guest = makeFrameDoc();
    const btn = new FakeEl("button", env.log, { ownerDocument: guest });
    btn.appendText("Guest");
    guest.body.append(btn);
    const first = new FakeEl("button", env.log).stamp("n1");
    env.document.body.append(first);
    guestFrame(guest, env.document.body, { visibility: "hidden" });
    const after = new FakeEl("button", env.log);
    env.document.body.append(after);
    expect(pressOn("n1", "Tab")).toEqual({ ok: true });
    expect(guest.activeElement).not.toBe(btn);
    expect(env.document.activeElement).toBe(after);
  });

  test("Tab skips a frame inside a hidden host wrapper", () => {
    const guest = makeFrameDoc();
    const btn = new FakeEl("button", env.log, { ownerDocument: guest });
    btn.appendText("Guest");
    guest.body.append(btn);
    const first = new FakeEl("button", env.log).stamp("n1");
    env.document.body.append(first);
    const wrap = new FakeEl("div", env.log, { hidden: true });
    guestFrame(guest, wrap);
    env.document.body.append(wrap);
    const after = new FakeEl("button", env.log);
    env.document.body.append(after);
    expect(pressOn("n1", "Tab")).toEqual({ ok: true });
    expect(guest.activeElement).not.toBe(btn);
    expect(env.document.activeElement).toBe(after);
  });

  test("tap sends nothing to an inert-wrapped guest button", () => {
    const { guest, btn } = inertGuestFrame();
    const result = evalInFakeDom<Record<string, unknown>>(
      performScript({ refId: "n9", action: { kind: "tap" } as never }),
    );
    expect(result).toEqual(INERT);
    expect(env.log).toEqual([]);
    expect(guest.activeElement).not.toBe(btn);
  });

  test("press sends nothing to an inert-wrapped guest button", () => {
    const { guest, btn } = inertGuestFrame();
    expect(pressOn("n9", "Enter")).toEqual(INERT);
    expect(env.log).toEqual([]);
    expect(guest.activeElement).not.toBe(btn);
  });
});

describe("own-window dispatch, own-document execCommand, cross-boundary Tab", () => {
  test("the fake frame document uses its own window, distinct from the host window", () => {
    const guest = makeFrameDoc();
    const hostView = env.document.defaultView as { KeyboardEvent: unknown };
    expect(guest.defaultView).not.toBe(env.document.defaultView);
    expect(guest.defaultView.KeyboardEvent).not.toBe(hostView.KeyboardEvent);
    expect(guest.defaultView.KeyboardEvent).not.toBe(FakeEvent);
  });

  test("the first tap inside a frame fires no blur on its body, and one across it names no target", () => {
    const guest = makeFrameDoc();
    guest.activeElement = guest.body;
    const inside = frameButton(guest, "Inside").stamp("n1");
    const frame = guestFrame(guest, env.document.body);
    const outside = env.document.body.append(new FakeEl("button", env.log)).stamp("n2");
    env.document.activeElement = frame;
    evalInFakeDom(performScript({ refId: "n1", action: { kind: "tap" } }));
    expect(env.log).not.toContain("BODY:blur");
    evalInFakeDom(performScript({ refId: "n2", action: { kind: "tap" } }));
    const blur = inside.dispatched.find(({ type }) => type === "blur");
    expect(blur).toBeDefined();
    expect(blur?.relatedTarget).toBe(null);
    expect(env.document.activeElement).toBe(outside);
  });

  test("a frame's body that is an editor gets its blur", () => {
    const guest = makeFrameDoc();
    guest.body.isContentEditable = true;
    guest.activeElement = guest.body;
    env.document.activeElement = guestFrame(guest, env.document.body);
    env.document.body.append(new FakeEl("button", env.log).stamp("n1"));
    evalInFakeDom(performScript({ refId: "n1", action: { kind: "tap" } }));
    expect(env.log.filter((line) => line === "BODY:blur").length).toBe(1);
  });

  // The fake field classes and styles belong to one window, as in a browser.
  test("fill sets the value with the field class of the frame's own window", () => {
    for (const tag of ["input", "textarea"]) {
      const guest = makeFrameDoc();
      const field = new FakeEl(tag, env.log, { ownerDocument: guest, value: "old" }).stamp("n1");
      guest.body.append(field);
      const frame = guestFrame(guest, env.document.body);
      const result = evalInFakeDom<unknown>(
        performScript({ refId: "n1", action: { kind: "fill", value: "new" } as never }),
      );
      expect(result).toEqual({ ok: true });
      expect(field.value).toBe("new");
      frame.contentDocument = null;
    }
  });

  test("Tab asks the frame's own window for the style of what is in it", () => {
    const guest = makeFrameDoc();
    const first = frameButton(guest, "First").stamp("n1");
    frameButton(guest, "Hidden").visibility = "hidden";
    const third = frameButton(guest, "Third");
    guestFrame(guest, env.document.body);
    pressOn("n1", "Tab");
    expect(guest.activeElement).toBe(third);
    expect(first.visibility).toBeUndefined();
  });

  test("press on a guest button dispatches KeyboardEvents from the guest window", () => {
    const guest = makeFrameDoc();
    const btn = frameButton(guest, "Save").stamp("n77");
    guestFrame(guest, env.document.body);
    expect(pressOn("n77", "Enter")).toEqual({ ok: true });
    const keys = btn.dispatched.filter((e) => e.type !== "click");
    expect(keys.map((e) => e.type)).toEqual(["keydown", "keypress", "keyup"]);
    for (const ev of keys) {
      expect(ev).toBeInstanceOf(guest.defaultView.KeyboardEvent);
      expect(ev.constructor).toBe(guest.defaultView.KeyboardEvent);
      expect(ev.constructor).not.toBe(FakeEvent);
    }
  });

  test("tap on a guest button dispatches Pointer/Mouse events from the guest window", () => {
    const guest = makeFrameDoc();
    const btn = frameButton(guest, "Draw").stamp("n77");
    guestFrame(guest, env.document.body);
    const result = evalInFakeDom<Record<string, unknown>>(
      performScript({ refId: "n77", action: { kind: "tap" } as never }),
    );
    expect(result).toEqual({ ok: true });
    const byType = new Map(btn.dispatched.map((e) => [e.type, e]));
    expect(byType.get("pointerdown")).toBeInstanceOf(
      guest.defaultView.PointerEvent,
    );
    expect(byType.get("mousedown")?.constructor).toBe(
      guest.defaultView.MouseEvent,
    );
    expect(byType.get("mousedown")?.constructor).not.toBe(FakeEvent);
  });

  test("character insertion on a contenteditable inside a frame goes through the frame document's execCommand only", () => {
    const guest = makeFrameDoc();
    const editor = new FakeEl("div", env.log, {
      isContentEditable: true,
      tabIndex: 0,
      ownerDocument: guest,
    }).stamp("n9");
    guest.body.append(editor);
    guestFrame(guest, env.document.body);
    expect(pressOn("n9", "x")).toEqual({ ok: true });
    expect(guest.execCommandCalls).toEqual([
      { command: "insertText", value: "x" },
    ]);
    expect(env.document.execCommandCalls).toEqual([]);
    const inputs = editor.dispatched.filter((e) => e.type === "input");
    expect(inputs).toHaveLength(1);
    expect(inputs[0]?.constructor).toBe(guest.defaultView.InputEvent);
  });

  test("fill on a contenteditable inside a frame clears and inserts through the frame document only", async () => {
    const guest = makeFrameDoc();
    const editor = new FakeEl("div", env.log, {
      isContentEditable: true,
      tabIndex: 0,
      ownerDocument: guest,
    }).stamp("n9");
    editor.appendText("old");
    guest.body.append(editor);
    guestFrame(guest, env.document.body);
    const result = await evalInFakeDom<Record<string, unknown>>(
      performScript({
        refId: "n9",
        action: { kind: "fill", value: "hi" } as never,
      }),
    );
    expect(result).toEqual({ ok: true });
    expect(guest.execCommandCalls).toEqual([
      { command: "selectAllChildren", value: editor },
      { command: "selectionchange", value: null },
      { command: "delete", value: null },
      { command: "insertText", value: "h" },
      { command: "insertText", value: "i" },
    ]);
    expect(env.document.execCommandCalls).toEqual([]);
  });

  test("in a frame that is all editable, the keys go to its body", async () => {
    const guest = makeFrameDoc();
    guest.body.isContentEditable = guest.documentElement.isContentEditable = true;
    const line = new FakeEl("p", env.log, { isContentEditable: true, ownerDocument: guest }).stamp("n9");
    line.appendText("old");
    guest.body.append(line);
    guestFrame(guest, env.document.body);
    expect(await evalInFakeDom<unknown>(performScript({ refId: "n9", action: { kind: "fill", value: "hi" } as never }))).toEqual({ ok: true });
    expect(guest.body.dispatched.filter((e) => e.type === "keydown")).toHaveLength(2);
    expect(guest.documentElement.dispatched).toEqual([]);
  });

  test("the page around a frame has the focus too, while an editor of the frame keeps it", async () => {
    const guest = makeFrameDoc();
    for (const doc of [guest, env.document]) Object.assign(doc, { hasFocus: () => false });
    const editor = new FakeEl("div", env.log, { isContentEditable: true, tabIndex: 0, ownerDocument: guest }).stamp("n9");
    guest.body.append(editor);
    const frame = guestFrame(guest, env.document.body);
    // The browser gives the focus to the frame around it too.
    editor.listeners.focus = [() => Object.assign(env.document, { activeElement: frame })];
    const field = new FakeEl("input", env.log);
    env.document.body.append(field);
    const answers = () => [guest, env.document].map((doc) => (doc as unknown as { hasFocus(): boolean }).hasFocus());
    await evalInFakeDom<unknown>(performScript({ refId: "n9", action: { kind: "fill", value: "hi" } as never }));
    expect(answers()).toEqual([true, true]);
    field.focus();
    expect(answers()).toEqual([false, false]);
  });

  test("a refusing frame execCommand fails the fill; the host execCommand is never consulted", () => {
    const guest = makeFrameDoc();
    guest.execCommandResult = false;
    const editor = new FakeEl("div", env.log, {
      isContentEditable: true,
      tabIndex: 0,
      ownerDocument: guest,
    }).stamp("n9");
    editor.appendText("first line");
    guest.body.append(editor);
    guestFrame(guest, env.document.body);
    const result = evalInFakeDom<Record<string, unknown>>(
      performScript({
        refId: "n9",
        action: { kind: "fill", value: "replacement" } as never,
      }),
    );
    expect(result.__e2eError).toBe("UNSUPPORTED_CAPABILITY");
    expect(editor.textContent).toBe("first line");
    expect(editor.dispatched.map((e) => e.type)).not.toContain("input");
    expect(guest.execCommandCalls).toEqual([
      { command: "selectAllChildren", value: editor },
      { command: "selectionchange", value: null },
      { command: "delete", value: null },
    ]);
    expect(env.document.execCommandCalls).toEqual([]);
  });

  test("Tab crosses host -> guest (forward)", () => {
    const guest = makeFrameDoc();
    const btn = new FakeEl("button", env.log, { ownerDocument: guest });
    guest.body.append(btn);
    const first = new FakeEl("button", env.log).stamp("n1");
    env.document.body.append(first);
    guestFrame(guest, env.document.body);
    env.document.body.append(new FakeEl("button", env.log));
    expect(pressOn("n1", "Tab")).toEqual({ ok: true });
    expect(guest.activeElement).toBe(btn);
  });

  test("Tab crosses guest -> host (forward)", () => {
    const guest = makeFrameDoc();
    const btn = new FakeEl("button", env.log, {
      ownerDocument: guest,
    }).stamp("n9");
    guest.body.append(btn);
    const before = new FakeEl("button", env.log);
    env.document.body.append(before);
    guestFrame(guest, env.document.body);
    const after = new FakeEl("button", env.log);
    env.document.body.append(after);
    expect(pressOn("n9", "Tab")).toEqual({ ok: true });
    expect(env.document.activeElement).toBe(after);
    expect(env.document.activeElement).not.toBe(before);
  });

  test("Shift+Tab crosses guest -> host (backward)", () => {
    const guest = makeFrameDoc();
    const btn = new FakeEl("button", env.log, {
      ownerDocument: guest,
    }).stamp("n9");
    guest.body.append(btn);
    const before = new FakeEl("button", env.log);
    env.document.body.append(before);
    guestFrame(guest, env.document.body);
    env.document.body.append(new FakeEl("button", env.log));
    expect(pressOn("n9", "Shift+Tab")).toEqual({ ok: true });
    expect(env.document.activeElement).toBe(before);
  });

  test("an opacity-0 iframe element hides the whole frame subtree", () => {
    const guest = makeFrameDoc();
    frameButton(guest, "Draw");
    guestFrame(guest, env.document.body, { opacity: "0" });
    expect(findAll(readTree(), (n) => n.role === "iframe")).toHaveLength(0);
    expect(findAll(readTree(), (n) => n.name === "Draw")).toHaveLength(0);
  });

  test("an invisible iframe hides its contents, whatever they say", () => {
    const guest = makeFrameDoc();
    frameButton(guest, "Draw").visibility = "visible";
    guestFrame(guest, env.document.body, { visibility: "hidden" });
    expect(readTree()).toEqual([]);
  });

  test("an opacity-0 host ancestor hides frame contents (crossing frames)", () => {
    const guest = makeFrameDoc();
    frameButton(guest, "Draw");
    const wrap = new FakeEl("div", env.log, { opacity: "0" });
    env.document.body.append(wrap);
    guestFrame(guest, wrap);
    expect(findAll(readTree(), (n) => n.role === "iframe")).toHaveLength(0);
  });

  test("an opacity-0 wrapper inside the frame hides only its subtree", () => {
    const guest = makeFrameDoc();
    const wrap = new FakeEl("div", env.log, {
      opacity: "0",
      ownerDocument: guest,
    });
    const hidden = new FakeEl("button", env.log, { ownerDocument: guest });
    hidden.appendText("HiddenGuest");
    wrap.append(hidden);
    guest.body.append(wrap);
    frameButton(guest, "VisibleGuest");
    guestFrame(guest, env.document.body);
    const names = findAll(readTree(), () => true).map((n) => n.name);
    expect(names).not.toContain("HiddenGuest");
    expect(names).toContain("VisibleGuest");
  });

  test("an opacity-0 frame body leaves the iframe node childless (not unreadable)", () => {
    const guest = makeFrameDoc();
    frameButton(guest, "Draw");
    guestFrame(guest, env.document.body);
    guest.body.opacity = "0";
    const [node] = readTree().filter((n) => n.role === "iframe");
    expect(node).toBeDefined();
    expect(node?.children).toBeUndefined();
    expect(node?.text).not.toBe("(frame content not readable)");
  });

  test("press on a guest active-descendant option reaches the guest combobox owner", () => {
    const guest = makeFrameDoc();
    const input = new FakeEl("input", env.log, {
      attrs: {
        type: "text",
        role: "combobox",
        id: "guest-input",
        "aria-activedescendant": "guest-row-0",
      },
      ownerDocument: guest,
    });
    const option = new FakeEl("li", env.log, {
      attrs: { id: "guest-row-0", role: "option" },
      ownerDocument: guest,
    }).stamp("n9");
    option.appendText("Guest row");
    guest.body.append(input);
    guest.body.append(option);
    guestFrame(guest, env.document.body, { attrs: { title: "Guest" } });
    let picked = 0;
    input.handlers = {
      keydown: (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          picked += 1;
        }
      },
    };
    expect(pressOn("n9", "Enter")).toEqual({ ok: true });
    expect(picked).toBe(1);
    expect(option.dispatched).toHaveLength(0);
    expect(guest.activeElement).toBe(input);
  });

  test("Shift+Tab crosses host -> guest (backward)", () => {
    const guest = makeFrameDoc();
    const btn = new FakeEl("button", env.log, { ownerDocument: guest });
    guest.body.append(btn);
    env.document.body.append(new FakeEl("button", env.log));
    guestFrame(guest, env.document.body);
    const after = new FakeEl("button", env.log).stamp("n1");
    env.document.body.append(after);
    expect(pressOn("n1", "Shift+Tab")).toEqual({ ok: true });
    expect(guest.activeElement).toBe(btn);
  });
});
