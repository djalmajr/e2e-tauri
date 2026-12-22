import { describe, expect, test } from "bun:test";
import { EngineError } from "e2e/engine";
import {
  assertE2eWindow,
  PLUGIN_DEFAULT_PORT,
  resolveTauriOptions,
} from "../src/options.ts";
import { tauri } from "../src/index.ts";

const TITLE = "Sample App (e2e)";
const READY = "document.readyState === 'complete'";
const attach = { expectedTitle: TITLE, ready: READY, mode: "attach" } as const;
const spawn = {
  ...attach,
  mode: "spawn",
  launch: { command: "bash", args: ["scripts/e2e-app.sh"] },
} as const;

describe("resolveTauriOptions", () => {
  test("requires the isolated title and ready expression", () => {
    expect(() => resolveTauriOptions({} as never)).toThrow(/expectedTitle/);
    expect(() =>
      resolveTauriOptions({ expectedTitle: TITLE } as never),
    ).toThrow(/ready/);
    expect(() =>
      resolveTauriOptions({ ...attach, expectedTitle: "" }),
    ).toThrow(/expectedTitle/);
    expect(() => resolveTauriOptions({ ...attach, ready: " " })).toThrow(
      /ready/,
    );
  });

  test("defaults to the isolated e2e bridge, never the owner's", () => {
    const resolved = resolveTauriOptions(attach);
    expect(resolved.bridgeHost).toBe("127.0.0.1");
    expect(resolved.bridgePort).toBe(9323);
    expect(resolved.windowLabel).toBe("main");
    expect(resolved.readyTimeoutMs).toBe(30_000);
    expect(resolved.expectedTitle).toBe(TITLE);
    expect(resolved.ready).toBe(READY);
  });

  test("mode defaults to spawn with a 600s start timeout; attach is explicit", () => {
    expect(resolveTauriOptions(spawn).mode).toBe("spawn");
    expect(resolveTauriOptions(spawn).startTimeoutMs).toBe(600_000);
    expect(resolveTauriOptions(attach).mode).toBe("attach");
    expect(
      resolveTauriOptions({ ...spawn, startTimeoutMs: 1234 }).startTimeoutMs,
    ).toBe(1234);
    expect(() =>
      resolveTauriOptions({ ...attach, mode: "bogus" } as never),
    ).toThrow(/"spawn" or "attach"/);
    expect(() =>
      resolveTauriOptions({ ...attach, startTimeoutMs: 0 }),
    ).toThrow(/startTimeoutMs/);
    expect(() =>
      resolveTauriOptions({ ...attach, startTimeoutMs: -1 }),
    ).toThrow();
  });

  test("spawn requires a launch command and validates its shape", () => {
    expect(() => resolveTauriOptions(attach)).not.toThrow();
    expect(() =>
      resolveTauriOptions({ ...attach, mode: "spawn" }),
    ).toThrow(/launch/);
    const resolved = resolveTauriOptions(spawn);
    expect(resolved.launch?.command).toBe("bash");
    expect(resolved.launch?.args).toEqual(["scripts/e2e-app.sh"]);
    expect(() =>
      resolveTauriOptions({
        ...spawn,
        launch: { command: "" },
      }),
    ).toThrow(/launch.command/);
    expect(() =>
      resolveTauriOptions({
        ...spawn,
        launch: { command: "bash", args: [1] } as never,
      }),
    ).toThrow(/launch.args/);
    expect(() =>
      resolveTauriOptions({
        ...spawn,
        launch: { command: "bash", env: { BAD: 1 } } as never,
      }),
    ).toThrow(/launch.env/);
    expect(() =>
      resolveTauriOptions({
        ...spawn,
        launch: { command: "bash", bogus: true } as never,
      }),
    ).toThrow();
  });

  test("launch keeps a custom ready marker and extra ports, and validates both", () => {
    const launch = { command: "bash", readyMarker: "UP:", ports: [2446] };
    expect(resolveTauriOptions({ ...attach, launch }).launch).toEqual(launch);
    expect(() =>
      resolveTauriOptions({ ...attach, launch: { command: "bash", readyMarker: " " } }),
    ).toThrow(/launch.readyMarker/);
    for (const port of [0, 65_536, 1.5, "2446"]) {
      expect(() =>
        resolveTauriOptions({
          ...attach,
          launch: { command: "bash", ports: [port] } as never,
        }),
      ).toThrow(/launch.ports/);
    }
  });

  test("afterReady must be a function", () => {
    expect(resolveTauriOptions(attach).afterReady).toBeUndefined();
    expect(() =>
      resolveTauriOptions({ ...attach, afterReady: "open()" } as never),
    ).toThrow(/afterReady/);
  });

  test("resetOnStart defaults to false and must be a boolean", () => {
    expect(resolveTauriOptions(attach).resetOnStart).toBe(false);
    expect(
      resolveTauriOptions({ ...attach, resetOnStart: true }).resetOnStart,
    ).toBe(true);
    expect(() =>
      resolveTauriOptions({ ...attach, resetOnStart: "yes" } as never),
    ).toThrow(/resetOnStart/);
  });

  test("refuses the owner's bridge port 9223 with INVALID_CONFIG", () => {
    expect(() =>
      resolveTauriOptions({ ...attach, bridgePort: 9223 }),
    ).toThrow(/refused.*default port/);
    expect(() =>
      resolveTauriOptions({ ...attach, bridgePort: PLUGIN_DEFAULT_PORT }),
    ).toThrow(/9223/);
    expect(() =>
      tauri({ ...attach, bridgePort: 9223 }),
    ).toThrow(/9223/);
  });

  test("rejects out-of-range ports and unknown options", () => {
    expect(() => resolveTauriOptions({ ...attach, bridgePort: 0 })).toThrow();
    expect(() =>
      resolveTauriOptions({ ...attach, bridgePort: 70_000 }),
    ).toThrow();
    expect(() =>
      resolveTauriOptions({ ...attach, bogus: 1 } as never),
    ).toThrow();
  });
});

describe("assertE2eWindow (identity guard)", () => {
  test("accepts the isolated instance by label and title", () => {
    const win = assertE2eWindow(
      [{ label: "main", title: TITLE }],
      "main",
      TITLE,
    );
    expect(win.title).toBe(TITLE);
  });

  test("negative control: a different title is refused (mutation guard)", () => {
    expect(() =>
      assertE2eWindow([{ label: "main", title: "Sample App" }], "main", TITLE),
    ).toThrow(/expected "Sample App \(e2e\)"/);
    try {
      assertE2eWindow([{ label: "main", title: "Sample App" }], "main", TITLE);
      throw new Error("unreachable");
    } catch (err) {
      expect(err).toBeInstanceOf(EngineError);
      expect((err as EngineError).code).toBe("INVALID_STATE");
    }
  });

  test("a missing window label is refused", () => {
    expect(() =>
      assertE2eWindow([{ label: "other", title: TITLE }], "main", TITLE),
    ).toThrow(/no window labelled "main"/);
    expect(() => assertE2eWindow([], "main", TITLE)).toThrow(
      /no window labelled/,
    );
  });
});
