import { afterEach, beforeEach, expect, test } from "bun:test";
import { READER_SOURCE } from "../src/reader.ts";
import { FakeEl, evalInFakeDom, installFakeDom, type FakeDomEnv } from "./fake-dom.ts";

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
