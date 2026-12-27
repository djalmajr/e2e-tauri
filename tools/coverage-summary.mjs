// Writes what `coverage.mjs report --missing` says as a page: the summary of the
// CI run and, after each version, docs/ux/coverage/summary.md.
//
//   node tools/coverage-summary.mjs <file>
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const file = process.argv[2];
if (!file) throw new Error("usage: node tools/coverage-summary.mjs <file>");

const tool = join(import.meta.dirname, "coverage/coverage.mjs");
const { status, stdout, error } = spawnSync(process.execPath, [tool, "report", "--missing"], {
  encoding: "utf8",
  stdio: ["ignore", "pipe", "inherit"],
});
if (error) throw error;
// 3: a source is absent, or measured other files than the present ones.
const whole = status === 0;
if (!whole && status !== 3) {
  process.stdout.write(stdout);
  process.exit(status ?? 1);
}

const { version } = JSON.parse(readFileSync(join(import.meta.dirname, "../package.json"), "utf8"));
// Only a tag is the version itself: other code names its commit too.
const commit = () => spawnSync("git", ["rev-parse", "--short=7", "HEAD"], { encoding: "utf8" }).stdout.trim();
const measured = process.env.GITHUB_REF_TYPE === "tag" ? version : `${version}, at ${commit()}`;
const system = { darwin: "macOS", linux: "Linux", win32: "Windows" }[process.platform] ?? process.platform;
const day = new Date().toISOString().slice(0, 10);
const page = `# What the tests use in ${measured}

Written by \`node tools/coverage-summary.mjs\` on ${day}. [How to read it](https://github.com/djalmajr/e2e-tauri/blob/main/docs/ux/coverage/README.md).

Measured on ${system}: code that runs only on another system is listed as never run, also when CI tests it there.
${whole ? "" : "\n**Not complete:** the report below says what is not measured. Do not compare it with another one.\n"}
\`\`\`text
${stdout.trimEnd()}
\`\`\`
`;
writeFileSync(file, page);
process.stdout.write(page);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, page);
