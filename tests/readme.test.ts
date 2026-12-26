import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const source = readdirSync(join(root, "src"))
  .map((file) => readFileSync(join(root, "src", file), "utf8"))
  .join("\n")
  // A message is not what a comment says.
  .replace(/\/\*[^]*?\*\/|^\s*\/\/.*$/gm, "");

/** Messages of Node and of Tauri. */
const OF_OTHERS = ["setTypeOfService EINVAL", "window.… not allowed"];

test("the messages that Troubleshooting quotes are the ones the package gives", () => {
  const section = /^## Troubleshooting$([^]*?)(?:^## |(?![^]))/m.exec(readFileSync(join(root, "README.md"), "utf8"))![1]!;
  const quoted = [...section.matchAll(/^- \*\*"([^"]+)"/gm)].map(([, message]) => message!);
  const ours = quoted.filter((message) => !OF_OTHERS.includes(message));
  expect(ours).not.toEqual([]);
  expect(quoted.length - ours.length).toBe(OF_OTHERS.length);

  const absent = ours.filter((message) => {
    // A value of the moment is `${...}` in the source.
    const parts = message.split(/…|0\.0\.0\.0/).map((part) => part.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    return !new RegExp(parts.filter(Boolean).join("\\s*\\$\\{[^\n]*?\\}[^\n]*?"), "m").test(source);
  });
  expect(absent).toEqual([]);
});
