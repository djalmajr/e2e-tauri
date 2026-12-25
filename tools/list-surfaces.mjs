// Prints, as JSON, what the engine offers to a test. The list comes from the
// engine itself, so a new action shows up as never used until a test uses it.
//
//   node tools/list-surfaces.mjs action|fixture
import { tauri } from "../src/index.ts";

const engine = tauri({ mode: "attach", bridgePort: 9423, expectedTitle: "none", ready: "true" });

const lists = {
  action: () => [
    ...engine.actions,
    ...engine.pointerActions.map((kind) => `${kind} at a point`),
    ...Object.keys(engine.keyboard).map((name) => `keyboard ${name}`),
    ...Object.keys(engine.session).map((name) => `session ${name}`),
    ...Object.keys(engine.artifacts),
  ],
  fixture: () => {
    let tools = [];
    engine.fixtures.tauri({ fixture: (_name, api) => (tools = Object.keys(api)) });
    return tools;
  },
};

console.log(JSON.stringify(lists[process.argv[2]]()));
