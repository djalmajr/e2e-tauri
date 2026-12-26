// What a person does with the package at a terminal: install it, ask the
// doctor, and read a failure. It needs the network, `bun run build`, and the
// binary that `bun run test:example` builds.
//
//   node --test tools/cli/cli.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { test } from "node:test";

const root = join(import.meta.dirname, "../..");
const { peerDependencies } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

function run(command, args, options = {}) {
  // On Windows, npm is a script: it goes through a shell, where no argument here needs quotes.
  const shell = process.platform === "win32" && command === "npm";
  const { status, stdout, stderr, error } = spawnSync(command, args, { encoding: "utf8", shell, ...options });
  assert.equal(error, undefined);
  return { status, output: stdout + stderr };
}
const e2e = (args, env) =>
  run(process.execPath, [join(root, "node_modules/e2e/dist/cli/bin.js"), ...args], { env: { ...process.env, NO_COLOR: "1", ...env } });

const portIsFree = () =>
  new Promise((done) => {
    const socket = createConnection({ host: "127.0.0.1", port: 9423 });
    socket.once("error", () => done(true));
    socket.once("connect", () => {
      socket.destroy();
      done(false);
    });
  });

test("the packed package installs in an empty folder, and can be imported", () => {
  mkdirSync(join(root, ".tmp"), { recursive: true });
  const folder = mkdtempSync(join(root, ".tmp/install-"));
  try {
    const cwd = { cwd: folder };
    const packed = run("npm", ["pack", "--pack-destination", ".", "--ignore-scripts", "../.."], cwd);
    assert.equal(packed.status, 0, packed.output);
    writeFileSync(join(folder, "package.json"), JSON.stringify({ private: true, type: "module" }));
    const [archive] = readdirSync(folder).filter((name) => name.endsWith(".tgz"));
    const installed = run("npm", ["install", "--no-audit", "--no-fund", `./${archive}`], cwd);
    assert.equal(installed.status, 0, installed.output);

    // The peer dependency comes by itself, in the version that the package asks for.
    const cli = JSON.parse(readFileSync(join(folder, "node_modules/e2e/package.json"), "utf8"));
    assert.equal(cli.version, peerDependencies.e2e);
    const script = 'import { tauri } from "e2e-tauri"; console.log(import.meta.resolve("e2e-tauri"), typeof tauri);';
    const imported = run(process.execPath, ["--input-type=module", "--eval", script], cwd);
    assert.match(imported.output, /install-[^/]+\/node_modules\/e2e-tauri\/dist\/\S+ function\n$/);
  } finally {
    rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("the doctor accepts the configuration of the example, and opens no app", async () => {
  const { status, output } = e2e(["doctor", "--config", join(root, "examples/minimal/e2e.config.ts")]);
  assert.equal(status, 0, output);
  assert.match(output, /targets: notes \(tauri\)/);
  assert.ok(await portIsFree());
});

test("a failed assertion gives exit 1, the line of the test, and a picture of the page", async () => {
  assert.ok(await portIsFree(), "port 9423 is in use: another app is open");
  const { status, output } = e2e(["run", "--config", join(import.meta.dirname, "e2e.config.ts")], { E2E_TAURI_MODE: "launch" });
  assert.equal(status, 1, output);
  // The line of the assertion, or of its test when the CLI does not find it.
  assert.match(output, /tests[\\/]fails\.e2e\.ts:[34] > asks for a heading that is not there/);
  assert.match(output, /getByRole\("heading", name: "Nowhere"\)/);
  const [, trace] = output.match(/trace (\S+)trace\.md/) ?? [];
  const pictures = readdirSync(join(import.meta.dirname, trace), { recursive: true }).filter((name) => name.endsWith(".png"));
  assert.ok(pictures.length > 0, `no picture in ${trace}`);
  assert.equal(readFileSync(join(import.meta.dirname, trace, pictures[0])).subarray(1, 4).toString(), "PNG");
  assert.ok(await portIsFree());
});
