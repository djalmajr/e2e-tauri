/**
 * The screen of an agent leaves out what no person can reach: what is `inert`,
 * or behind the modal dialog on top. A locator of a test finds all of it. What
 * is left out here is what Chromium leaves out of its accessibility tree.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { SemanticNode } from "e2e/engine";
import { tauri } from "../src/index.ts";
import { type ReaderPayload, readerScript } from "../src/reader.ts";
import { HIDE_SCRIPT, SHOW_SCRIPT } from "../src/screenshot.ts";
import {
  FakeEl,
  attachFrameDocument,
  evalInFakeDom,
  installFakeDom,
  makeFakeFrameDocument,
  serveFakePage,
  type FakeDomEnv,
} from "./fake-dom.ts";

let env: FakeDomEnv;
const opened: Array<() => unknown> = [];
beforeEach(() => {
  env = installFakeDom();
});
afterEach(async () => {
  for (const close of opened.splice(0).reverse()) await close();
  env.restore();
});

/** An element with a test id, by which the tests below name it. */
function make(id: string, tag: string, doc = env.document.body.ownerDocument, extra: Record<string, unknown> = {}) {
  const el = new FakeEl(tag, env.log, { attrs: { "data-testid": id }, ownerDocument: doc });
  return Object.assign(el, extra);
}
function add(id: string, tag = "button", parent: FakeEl = env.document.body, extra = {}): FakeEl {
  return parent.append(make(id, tag, parent.ownerDocument, extra));
}
const modal = (id: string, parent?: FakeEl) => add(id, "dialog", parent, { modal: true });
function frameIn(id: string, parent?: FakeEl, extra = {}) {
  const doc = makeFakeFrameDocument(env.log);
  const frame = attachFrameDocument(add(id, "iframe", parent, extra), doc);
  return { frame, doc, body: doc.body };
}

const idsOf = (nodes: readonly SemanticNode[] = []): string[] =>
  nodes.flatMap((node) => [...(node.testId ? [node.testId] : []), ...idsOf(node.children)]);
const read = (onlyReachable?: boolean, cap = 800) =>
  evalInFakeDom<ReaderPayload>(readerScript(cap, onlyReachable));
/** What an agent gets. */
const screen = () => idsOf(read(true).nodes);
/** What a locator looks in. */
const all = () => idsOf(read().nodes);

test("what is inert is left out, and a locator still finds it", () => {
  add("before");
  const section = add("section", "section", undefined, { inert: true });
  add("inside", "button", add("part", "div", section));
  add("after");
  expect(screen()).toEqual(["before", "after"]);
  expect(all()).toEqual(["before", "section", "part", "inside", "after"]);
  section.inert = false;
  expect(screen()).toEqual(all());
});

test("what is behind the dialog is left out until it closes, and a locator still finds it", () => {
  add("before");
  const dialog = modal("dialog");
  add("inside", "button", add("part", "div", dialog));
  add("after");
  expect(screen()).toEqual(["dialog", "part", "inside"]);
  expect(all()).toEqual(["before", "dialog", "part", "inside", "after"]);
  dialog.modal = false;
  expect(screen()).toEqual(all());
});

test("what contains the dialog is left out with its text, and the dialog in it stays", () => {
  env.document.body.appendText("Words of the page");
  const main = add("main", "main");
  main.appendText("Words around");
  add("inside", "button", modal("dialog", add("article", "article", main)));
  expect(screen()).toEqual(["dialog", "inside"]);
  expect(JSON.stringify(read(true).nodes)).not.toContain("Words");
  expect(JSON.stringify(read().nodes)).toContain("Words of the page");
});

test("a dialog stays when what is around it is inert, and not when it is inert itself", () => {
  const around = add("around", "main", undefined, { inert: true });
  add("beside", "button", around);
  const dialog = modal("dialog", around);
  const part = add("part", "div", dialog);
  add("inside", "button", part);
  expect(screen()).toEqual(["dialog", "part", "inside"]);
  part.inert = true;
  expect(screen()).toEqual(["dialog"]);
  dialog.inert = true;
  expect(screen()).toEqual([]);
});

test("of two dialogs only the one that opened last stays, whatever the order in the page", () => {
  const inOne = add("in one", "button", modal("one"));
  const inTwo = add("in two", "button", modal("two"));
  // A dialog takes the focus as it opens.
  inOne.focus();
  expect(screen()).toEqual(["one", "in one"]);
  inTwo.focus();
  expect(screen()).toEqual(["two", "in two"]);
});

test("a dialog opened from inside another leaves the rest of that one out", () => {
  const lower = modal("lower");
  add("beside", "button", lower);
  add("inside", "button", modal("upper", lower)).focus();
  expect(screen()).toEqual(["upper", "inside"]);
});

test("an open popover is left out when it is outside the dialog, and stays inside it", () => {
  add("in outer", "button", add("outer", "div", undefined, { popoverOpen: true }));
  const dialog = modal("dialog");
  add("in inner", "button", add("inner", "div", dialog, { popoverOpen: true }));
  expect(screen()).toEqual(["dialog", "inner", "in inner"]);
});

test("a frame that is behind or inert is left out with all it holds, also an open dialog", () => {
  const { frame, body } = frameIn("frame");
  add("in frame", "button", body);
  add("in its dialog", "button", modal("its dialog", body));
  const dialog = modal("dialog");
  expect(screen()).toEqual(["dialog"]);
  dialog.modal = false;
  frame.inert = true;
  expect(screen()).toEqual(["dialog"]);
  frame.inert = false;
  expect(screen()).toEqual(["frame", "its dialog", "in its dialog", "dialog"]);
});

test("a dialog in a frame leaves out the rest of that frame only", () => {
  add("before");
  const { body } = frameIn("frame");
  add("in frame", "button", body);
  modal("its dialog", body);
  const other = frameIn("other");
  add("in other", "button", other.body);
  add("after");
  expect(screen()).toEqual(["before", "frame", "its dialog", "other", "in other", "after"]);
});

test("a frame in the dialog is read, and the page around it is still behind", () => {
  add("before");
  const { body } = frameIn("frame", modal("dialog"));
  add("in frame", "button", body);
  modal("its dialog", body);
  add("after");
  expect(screen()).toEqual(["dialog", "frame", "its dialog"]);
});

test("what a slot shows in the dialog of a component stays", () => {
  const host = add("host", "x-dialog");
  const dialog = host.appendToShadow(make("dialog", "dialog", undefined, { modal: true }));
  host.appendToShadow(make("beside", "button"));
  const slot = add("slot", "slot", dialog);
  add("slotted", "button", host).assignedSlot = slot;
  add("in no slot", "button", host);
  expect(screen().sort()).toEqual(["dialog", "slot", "slotted"]);
  slot.inert = true;
  expect(screen()).toEqual(["dialog"]);
});

test("a dialog that is not modal, one by its role only and a fullscreen element leave out nothing", () => {
  add("page");
  add("in open", "button", add("open", "dialog", undefined, { open: true }));
  const role = add("by role", "div");
  role.setAttribute("role", "dialog");
  role.setAttribute("aria-modal", "true");
  // ':modal' matches an element in fullscreen too.
  add("in fullscreen", "button", add("fullscreen", "div", undefined, { modal: true }));
  expect(screen()).toEqual(["page", "open", "in open", "by role", "fullscreen", "in fullscreen"]);
});

test("a name keeps the text of what is left out", () => {
  const button = add("save", "button", modal("dialog"));
  button.appendText("Save");
  const icon = add("hint", "span", button, { inert: true });
  icon.appendText(" all");
  const names = (nodes: readonly SemanticNode[]) => JSON.stringify(nodes).match(/"name":"Save all"/g)?.length;
  expect(names(read(true).nodes)).toBe(1);
  expect(names(read().nodes)).toBe(1);
  expect(screen()).toEqual(["dialog", "save"]);
});

test("what is left out does not count toward the limit of nodes", () => {
  for (let i = 0; i < 20; i++) add(`page ${i}`);
  add("inside", "button", modal("dialog"));
  add("inert", "div", undefined, { inert: true });
  const { nodes, truncated } = read(true, 2);
  expect([idsOf(nodes), truncated]).toEqual([["dialog", "inside"], false]);
  expect(read(true, 1).truncated).toBe(true);
  expect(read(false, 2).truncated).toBe(true);
});

test("nor does its depth, unless the dialog could be there", () => {
  let deep = add("top", "div");
  for (let i = 0; i < 60; i++) deep = add(`deep ${i}`, "div", deep);
  expect(read(true).truncated).toBe(true);
  const dialog = modal("dialog");
  expect(read(true).truncated).toBe(false);
  dialog.modal = false;
  modal("deep dialog", deep);
  // An agent has to know that the empty screen is not all there is.
  const { nodes, truncated } = read(true);
  expect([idsOf(nodes), truncated]).toEqual([[], true]);
});

test("the dialog on top is worked out once in each read", () => {
  let asked = 0;
  modal("other");
  modal("dialog");
  // The focus is nowhere, so the pointer has to say which one is on top.
  const page = env.document.body.ownerDocument!;
  const { elementFromPoint } = page;
  page.elementFromPoint = (x, y) => (asked++, elementFromPoint(x, y));
  for (let i = 0; i < 50; i++) add(`page ${i}`);
  expect(screen()).toEqual(["dialog"]);
  // The middle of each, and again in what it hits until there is nothing more inside.
  expect(asked).toBeLessThanOrEqual(4);
});

test("what is around an element in fullscreen is left out, and a locator still finds it", () => {
  add("before");
  const main = add("main", "main");
  main.appendText("Words around");
  const full = add("full", "section", main);
  add("inside", "button", full);
  add("in popover", "button", add("popover", "div", undefined, { popoverOpen: true }));
  const everything = all();
  full.enterFullscreen();
  expect(screen()).toEqual(["full", "inside"]);
  expect(all()).toEqual(everything);
  expect(JSON.stringify(read(true).nodes)).not.toContain("Words");
});

test("a modal dialog is over what is in fullscreen", () => {
  const full = add("full", "section");
  add("inside", "button", full);
  add("yes", "button", modal("dialog", full)).focus();
  full.enterFullscreen();
  expect(screen()).toEqual(["dialog", "yes"]);
});

test("fullscreen in a frame leaves out the rest of the frame, and the page around it", () => {
  add("page");
  const { body } = frameIn("frame");
  add("beside", "button", body);
  const full = add("full", "section", body);
  add("inside", "button", full);
  full.enterFullscreen();
  expect(screen()).toEqual(["frame", "full", "inside"]);
});

test("of two dialogs the one on top is known by what it holds, when its middle is no part of it", () => {
  const upper = modal("upper");
  upper.pointerEvents = "none";
  add("panel", "div", upper).pointerEvents = "auto";
  const lower = modal("lower");
  // Nothing behind the one on top takes the pointer.
  lower.pointerEvents = "none";
  add("no", "button", lower);
  expect(screen()).toEqual(["upper", "panel"]);
});

test("an aria-hidden around the dialog on top, or on it, does not hide it", () => {
  const app = add("app", "div");
  add("page", "button", app);
  const dialog = modal("dialog", app);
  add("inside", "button", dialog);
  const part = add("part", "div", dialog);
  add("in part", "button", part);
  for (const el of [app, dialog, env.document.documentElement]) {
    el.setAttribute("aria-hidden", "true");
    expect(screen()).toEqual(["dialog", "inside", "part", "in part"]);
    // Before and after, a locator does not see what is hidden so.
    expect(all()).toEqual(el === dialog ? ["app", "page"] : []);
    el.removeAttribute("aria-hidden");
  }
  part.setAttribute("aria-hidden", "true");
  expect(screen()).toEqual(["dialog", "inside"]);
  app.setAttribute("aria-hidden", "true");
  app.display = "none";
  expect(screen()).toEqual([]);
  app.display = "block";
  dialog.visibility = "hidden";
  expect(screen()).toEqual([]);
});

test("the rest of an aria-hidden part that holds what is on top stays hidden, also in a dialog", () => {
  for (const outer of ["dialog", "section"]) {
    const over = add("over", outer);
    if (outer === "dialog") over.modal = true;
    else over.enterFullscreen();
    add("shown", "button", over);
    const part = add("part", "div", over);
    part.setAttribute("aria-hidden", "true");
    add("hidden", "button", part);
    const inner = add("inner", "div", part);
    inner.setAttribute("aria-hidden", "true");
    add("hidden too", "button", inner);
    const full = add("full", "section", inner);
    add("inside", "button", full);
    full.enterFullscreen();
    expect(screen()).toEqual(["over", "shown", "full", "inside"]);
    // One in it that has nothing on top hides what it is on.
    add("off", "div", full).setAttribute("aria-hidden", "true");
    expect(screen()).toEqual(["over", "shown", "full", "inside"]);
    // Around all of it, it takes nothing from the dialog, which is on top itself.
    env.document.body.setAttribute("aria-hidden", "true");
    expect(screen()).toEqual(outer === "dialog" ? ["over", "shown", "full", "inside"] : ["full", "inside"]);
    env.document.body.removeAttribute("aria-hidden");
    env.document.body.children.length = 0;
    Object.assign(env.document, { fullscreenElement: null });
  }
});

test("what a slot shows in the dialog stays when the component is aria-hidden", () => {
  const host = add("host", "x-dialog");
  host.setAttribute("aria-hidden", "true");
  const dialog = host.appendToShadow(make("dialog", "dialog", undefined, { modal: true }));
  add("slotted", "button", host).assignedSlot = add("slot", "slot", dialog);
  add("in no slot", "button", host);
  expect(screen().sort()).toEqual(["dialog", "slot", "slotted"]);
});

test("an aria-hidden in the dialog, around a slot only, changes nothing of what the slot shows", () => {
  const host = add("host", "x-dialog");
  const dialog = host.appendToShadow(make("dialog", "dialog", undefined, { modal: true }));
  const part = add("part", "div", dialog);
  add("slotted", "button", host).assignedSlot = add("slot", "slot", part);
  part.setAttribute("aria-hidden", "true");
  expect(screen().sort()).toEqual(["dialog", "slotted"]);
});

test("an aria-hidden around the frame that is in fullscreen takes nothing from what is in it", () => {
  const app = add("app", "div");
  app.setAttribute("aria-hidden", "true");
  const { body } = frameIn("frame", app);
  const first = add("first", "section", body);
  first.enterFullscreen();
  add("second", "section", body).enterFullscreen();
  expect(screen()).toEqual(["frame", "first", "second"]);
});

test("an aria-hidden around what is in fullscreen does not hide it", () => {
  const app = add("app", "div");
  app.setAttribute("aria-hidden", "true");
  add("page", "button", app);
  add("full", "section", app).enterFullscreen();
  expect(screen()).toEqual(["full"]);
  expect(all()).toEqual([]);
});

async function engineOn(answer?: (script: string) => unknown) {
  const server = serveFakePage(answer);
  opened.push(() => server.stop(true));
  const engine = tauri({
    mode: "attach",
    bridgePort: server.port!,
    expectedTitle: "Sample App (e2e)",
    ready: "true",
  });
  const signal = new AbortController().signal;
  await engine.init!({ signal, log: () => {} } as never);
  opened.push(() => engine.dispose!({} as never));
  return { engine, context: { timeoutMs: 5_000, signal } as never };
}

const stateOf = (id: string, onlyReachable?: boolean): unknown => {
  const find = (nodes: readonly SemanticNode[] = []): SemanticNode | undefined => {
    for (const node of nodes) {
      const found = node.testId === id ? node : find(node.children);
      if (found) return found;
    }
  };
  const node = find(read(onlyReachable).nodes);
  if (!node) throw new Error(`${id} was not read`);
  return node.states?.selected;
};

test.each(["true", "page", "step", "location", "other", " true "])(
  "aria-current=%p reads as selected for an agent, and says nothing to a locator",
  (value) => {
    add("row").setAttribute("aria-current", value);
    expect(stateOf("row", true)).toBe(true);
    expect(stateOf("row")).toBeUndefined();
  },
);

// In a calendar, date is today, and the day that was chosen is another.
test.each(["false", "", " ", "date", "time"])("aria-current=%p says nothing of what is chosen", (value) => {
  add("row").setAttribute("aria-current", value);
  expect(stateOf("row", true)).toBeUndefined();
});

test("what an element says of its own selection wins over aria-current", () => {
  const tab = add("tab");
  tab.setAttribute("aria-current", "true");
  tab.setAttribute("aria-selected", "false");
  const option = add("option", "option", add("list", "select"));
  option.setAttribute("aria-current", "true");
  expect(stateOf("tab", true)).toBe(false);
  expect(stateOf("option", true)).toBe(false);
});

test("the current one is on the screen of an agent also when it only holds others", () => {
  const step = env.document.body.append(new FakeEl("div", env.log, { attrs: { "aria-current": "step" } }));
  add("inside", "span", step);
  const nodes = read(true).nodes;
  expect(nodes.map((node) => node.states?.selected)).toEqual([true]);
  expect(idsOf(nodes[0]?.children)).toEqual(["inside"]);
  // A locator gets the same tree as before.
  expect(read().nodes.map((node) => node.testId)).toEqual(["inside"]);
});

test("an element without aria-current says nothing of a selection", () => {
  add("row");
  expect(stateOf("row", true)).toBeUndefined();
});

test("observe leaves out what locate finds", async () => {
  add("page");
  add("inside", "button", modal("dialog"));
  const { engine, context } = await engineOn();
  expect(idsOf([(await engine.observe!(context)).root])).toEqual(["dialog", "inside"]);
  const button = { kind: "query", query: { kind: "role", value: { kind: "string", value: "button", exact: true } } };
  expect(idsOf(await engine.locate!(button as never, context))).toEqual(["page", "inside"]);
});

test("the second read of observe leaves it out too", async () => {
  add("page");
  const dialog = modal("dialog");
  const secret = add("secret", "input", dialog);
  secret.setAttribute("type", "password");
  let pictures = 0;
  // The field leaves before the first picture, which asks for another tree.
  const { engine, context } = await engineOn((script) => {
    if (script.includes(HIDE_SCRIPT)) {
      pictures++;
      dialog.children.length = 0;
      return 0;
    }
    return script.includes(SHOW_SCRIPT) ? true : undefined;
  });
  const seen = await engine.observe!(context, { pixels: true });
  expect(pictures).toBe(2);
  expect(idsOf([seen.root])).toEqual(["dialog"]);
});
