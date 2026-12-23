import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { READER_SOURCE, renderedTextScript } from "../src/reader.ts";
import {
  FakeEl,
  attachFrameDocument,
  evalInFakeDom,
  installFakeDom,
  makeFakeFrameDocument,
  type FakeDomEnv,
} from "./fake-dom.ts";

let env: FakeDomEnv;

beforeEach(() => {
  env = installFakeDom();
});

afterEach(() => {
  env.restore();
});

test("a name from content leaves out what is hidden from screen readers", () => {
  const button = new FakeEl("button", env.log);
  const key = new FakeEl("span", env.log, { attrs: { "aria-hidden": "true" } });
  key.appendText("F10");
  const label = new FakeEl("span", env.log);
  label.appendText("Salvar");
  const nested = new FakeEl("span", env.log, { attrs: { "aria-hidden": "true" } });
  nested.appendText("!");
  label.append(nested);
  button.append(key);
  button.append(label);
  button.appendText(" tudo");
  env.document.body.append(button);

  const { nodes } = evalInFakeDom<{ nodes: { role?: string; name?: string }[] }>(`${READER_SOURCE}({nodeCap: 800})`);
  expect(nodes.find(({ role }) => role === "button")?.name).toBe("Salvar tudo");
});

test("elements have the role HTML gives them", () => {
  const roles = {
    output: "status",
    dialog: "dialog",
    meter: "meter",
    figure: "figure",
    menu: "list",
    fieldset: "group",
    details: "group",
    optgroup: "group",
    thead: "rowgroup",
    tbody: "rowgroup",
    tfoot: "rowgroup",
    section: "region",
    form: "form",
  };
  for (const tag of Object.keys(roles)) {
    env.document.body.append(new FakeEl(tag, env.log, { attrs: { "aria-label": tag } }));
  }
  // Without a name these are not landmarks, and have nothing to show.
  env.document.body.append(new FakeEl("section", env.log));
  env.document.body.append(new FakeEl("form", env.log));

  const { nodes } = evalInFakeDom<{ nodes: { role?: string; name?: string }[] }>(`${READER_SOURCE}({nodeCap: 800})`);
  expect(nodes.map(({ role, name }) => [name, role])).toEqual(Object.entries(roles));
});

test("what can be edited is a textbox before anything else", () => {
  for (const tag of ["section", "fieldset", "div"]) {
    env.document.body.append(new FakeEl(tag, env.log, { attrs: { contenteditable: "true", "aria-label": tag } }));
  }
  const { nodes } = evalInFakeDom<{ nodes: { role?: string; name?: string }[] }>(`${READER_SOURCE}({nodeCap: 800})`);
  expect(nodes.map(({ role }) => role)).toEqual(["textbox", "textbox", "textbox"]);
});

test("a fieldset takes its name from its legend", () => {
  const fieldset = new FakeEl("fieldset", env.log);
  fieldset.append(new FakeEl("legend", env.log)).appendText("Delivery");
  env.document.body.append(fieldset);

  const { nodes } = evalInFakeDom<{ nodes: { role?: string; name?: string }[] }>(`${READER_SOURCE}({nodeCap: 800})`);
  expect([nodes[0]?.role, nodes[0]?.name]).toEqual(["group", "Delivery"]);
});

test("images have the role the CLI looks for", () => {
  for (const [tag, attrs] of [
    ["img", { alt: "Logo" }],
    ["div", { role: "img", "aria-label": "Chart" }],
    ["img", { alt: "" }],
  ] as const) {
    env.document.body.append(new FakeEl(tag, env.log, { attrs }));
  }

  const { nodes } = evalInFakeDom<{ nodes: { role?: string; name?: string }[] }>(`${READER_SOURCE}({nodeCap: 800})`);
  expect(nodes.map(({ role, name }) => [role, name])).toEqual([
    ["image", "Logo"],
    ["image", "Chart"],
  ]);
});

test("what is visible inside a hidden parent is read, and the parent is not", () => {
  const parent = new FakeEl("nav", env.log, { visibility: "hidden" });
  const seen = new FakeEl("button", env.log, { visibility: "visible" });
  seen.appendText("Seen");
  const unseen = new FakeEl("button", env.log);
  unseen.appendText("Unseen");
  parent.append(seen);
  parent.append(unseen);
  env.document.body.append(parent);

  const { nodes } = evalInFakeDom<{ nodes: { role?: string; name?: string }[] }>(`${READER_SOURCE}({nodeCap: 800})`);
  expect(nodes.map(({ role, name }) => [role, name])).toEqual([["button", "Seen"]]);
});

describe("the body itself", () => {
  interface Node {
    role?: string;
    text?: string;
    states?: { focused?: boolean };
    children?: Node[];
  }
  const read = () => evalInFakeDom<{ nodes: Node[] }>(`${READER_SOURCE}({nodeCap: 800})`).nodes;
  const button = (ownerDocument?: ReturnType<typeof makeFakeFrameDocument>) => {
    const el = new FakeEl("button", env.log, { ownerDocument });
    el.appendText("Go");
    return el;
  };

  test("its text is read, around what it holds and without a focus", () => {
    env.document.body.appendText("Bare words");
    env.document.body.append(button());
    env.document.activeElement = env.document.body;
    const [body, ...others] = read();
    expect(others).toEqual([]);
    expect(body?.text).toBe("Bare words");
    expect(body?.states?.focused).toBeUndefined();
    expect(body?.children?.map(({ role }) => role)).toEqual(["button"]);
  });

  test("without text it is left out, as before", () => {
    env.document.body.appendText(" \n ");
    env.document.body.append(button());
    expect(read().map(({ role }) => role)).toEqual(["button"]);
  });

  // Mutations captured: a body that takes one of the levels; no limit at all.
  test("48 levels are read inside the body, and inside that of a frame", () => {
    const nest = (body: FakeEl, levels: number, ownerDocument?: ReturnType<typeof makeFakeFrameDocument>) => {
      let parent = body;
      for (let i = 0; i < levels; i++) {
        parent = parent.append(new FakeEl("div", env.log, { ownerDocument }));
      }
      return parent;
    };
    nest(env.document.body, 48).append(button());
    nest(env.document.body, 49).append(button());
    expect(read().length).toBe(1);

    env.document.body.children.length = 0;
    const guest = makeFakeFrameDocument(env.log);
    env.document.body.append(attachFrameDocument(new FakeEl("iframe", env.log), guest));
    nest(guest.body, 47, guest).append(button(guest));
    nest(guest.body, 48, guest).append(button(guest));
    expect(read()[0]?.children?.length).toBe(1);
  });

  test("a document without a root is an empty page", () => {
    Object.assign(env.document, { body: null, documentElement: null });
    expect(read()).toEqual([]);
  });

  test("the text and the editor of a frame's body are read", () => {
    const guest = makeFakeFrameDocument(env.log);
    guest.body.appendText("Draft");
    guest.body.setAttribute("contenteditable", "true");
    guest.body.isContentEditable = true;
    guest.activeElement = guest.body;
    env.document.body.append(attachFrameDocument(new FakeEl("iframe", env.log), guest));
    const editor = read()[0]?.children?.[0];
    expect([editor?.role, editor?.text, editor?.states?.focused]).toEqual(["textbox", "Draft", true]);
  });
});

test("the rendered text of what a read found, in the page and in a frame", () => {
  const guest = makeFakeFrameDocument(env.log);
  const frame = attachFrameDocument(
    new FakeEl("iframe", env.log, { attrs: { title: "Guest" } }),
    guest,
  );
  const buttonWith = (body: FakeEl, innerText?: string) => {
    const el = new FakeEl("button", env.log, { ownerDocument: body.ownerDocument });
    el.appendText("Direct");
    body.append(Object.assign(el, { innerText }));
  };
  buttonWith(env.document.body, "All of it");
  buttonWith(env.document.body);
  buttonWith(guest.body, "In the frame");
  env.document.body.append(Object.assign(frame, { innerText: "" }));

  interface Node {
    ref: { id: string };
    children?: Node[];
  }
  const { nodes } = evalInFakeDom<{ nodes: Node[] }>(`${READER_SOURCE}({nodeCap: 800})`);
  const ids = [...nodes, ...nodes.flatMap(({ children = [] }) => children)].map(({ ref }) => ref.id);
  Object.assign(env.document.documentElement, { innerText: "The page" });
  expect(evalInFakeDom<unknown>(renderedTextScript([...ids, "root", "gone"]))).toEqual([
    "All of it",
    null,
    null,
    "In the frame",
    "The page",
    false,
  ]);
});
