// The example, saying which parts of the engine its tests use. Only for
// tools/coverage: in your project, start from e2e.config.ts.
import { defineEngine } from "e2e/engine";
import { used } from "../../tools/coverage/report-surface.mjs";
import config from "./e2e.config.ts";

/** The page changed in between, and the CLI tries again; or the run stopped. */
const isRefusal = ({ code, retryable }) =>
  code !== "CANCELLED" && !(code === "NODE_STALE" && retryable);

/** The same function, which also says how each call ended. */
const counted = (surface, id, call) => async (...args) => {
  const name = typeof id === "string" ? id : id(...args);
  try {
    const value = await call(...args);
    used(surface, name, "ok");
    return value;
  } catch (error) {
    if (isRefusal(error)) used(surface, name, "refused");
    throw error;
  }
};

const countedAll = (surface, prefix, calls) =>
  Object.fromEntries(
    Object.entries(calls).map(([name, call]) => [name, counted(surface, prefix + name, call)]),
  );

const [target] = config.targets;
// `capabilities` is what defineEngine works out from the rest.
const { capabilities, ...engine } = target.engine;
const opening = process.env.E2E_TAURI_MODE ?? "app";

export default {
  ...config,
  targets: [
    {
      ...target,
      engine: defineEngine({
        ...engine,
        // It builds and opens the app. `init` says that the app opened.
        prepare: async (info) => {
          try {
            return await engine.prepare(info);
          } catch (error) {
            if (isRefusal(error)) used("opening", opening, "refused");
            throw error;
          }
        },
        init: counted("opening", opening, engine.init),
        perform: counted("action", (_ref, action) => action.kind, engine.perform),
        performAt: counted("action", (_point, action) => `${action.kind} at a point`, engine.performAt),
        keyboard: countedAll("action", "keyboard ", engine.keyboard),
        session: countedAll("action", "session ", engine.session),
        artifacts: countedAll("action", "", engine.artifacts),
        fixtures: {
          tauri: (context) =>
            engine.fixtures.tauri({
              ...context,
              fixture: (name, api, options) =>
                context.fixture(name, countedAll("fixture", "", api), options),
            }),
        },
      }),
    },
  ],
};
