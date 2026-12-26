// A build and an app that leave a file in CLI_TEST_FOLDER when they run. See cli.test.mjs.
import { join } from "node:path";
import type { E2EConfig } from "e2e";
import { tauri } from "e2e-tauri";

const leaves = (name: string) => ({
  command: process.execPath,
  args: ["-e", `require("fs").writeFileSync(${JSON.stringify(join(process.env.CLI_TEST_FOLDER!, name))}, "")`],
});

export default {
  targets: [
    {
      name: "told",
      engine: tauri({
        expectedTitle: "Told (e2e)",
        ready: "true",
        bridgePort: 9423, // As in the example.
        startTimeoutMs: 5_000,
        app: { build: [leaves("build")], ...leaves("app") },
      }),
    },
  ],
} satisfies E2EConfig;
