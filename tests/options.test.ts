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

  describe("app", () => {
    const base = { expectedTitle: TITLE, ready: READY } as const;
    const app = { command: "./app" } as const;
    const codeOf = (options: unknown) => {
      try {
        resolveTauriOptions(options as never);
        return null;
      } catch (err) {
        return `${(err as { code?: string }).code}: ${(err as Error).message}`;
      }
    };

    test("spawn takes exactly one of launch and app", () => {
      expect(resolveTauriOptions({ ...base, app }).app).toEqual(app);
      expect(codeOf(base)).toMatch(/^INVALID_CONFIG: .*exactly one.*neither/);
      expect(codeOf({ ...spawn, app })).toMatch(/^INVALID_CONFIG: .*exactly one.*both/);
    });

    test("attach accepts and ignores both", () => {
      expect(codeOf({ ...attach, app })).toBeNull();
      expect(
        codeOf({ ...attach, app, launch: { command: "x" }, bridgeHost: "10.0.0.1" }),
      ).toBeNull();
    });

    test("keeps every field, and copies them", () => {
      const env = () => ({});
      const full = {
        build: [{ command: "cargo", args: ["build"], cwd: "src-tauri", env: { A: "1" } }],
        command: "./app",
        args: ["--flag"],
        cwd: "bin",
        env,
        ports: [2446],
      };
      const resolved = resolveTauriOptions({ ...base, app: full }).app;
      expect(resolved).toEqual(full);
      expect(resolved?.build?.[0]).not.toBe(full.build[0]);
      expect(
        resolveTauriOptions({ ...base, app: { ...app, env: { A: "1" } } }).app?.env,
      ).toEqual({ A: "1" });
    });

    for (const [name, value, message] of [
      ["null", null, /\bapp \}\) must be an object/],
      ["a string", "./app", /\bapp \}\) must be an object/],
      ["no command", {}, /app\.command/],
      ["a blank command", { command: " " }, /app\.command/],
      ["an unknown key", { ...app, readyMarker: "UP" }, /readyMarker/],
      ["args", { ...app, args: [1] }, /app\.args/],
      ["cwd", { ...app, cwd: 1 }, /app\.cwd/],
      ["env values", { ...app, env: { A: 1 } }, /app\.env/],
      ["an env string", { ...app, env: "A=1" }, /app\.env/],
      ["ports", { ...app, ports: [0] }, /app\.ports/],
      ["build that is not a list", { ...app, build: { command: "x" } }, /app\.build \}\) must be an array/],
      ["a build hole", { ...app, build: Array(1) }, /app\.build\[0\]/],
      ["a build command", { ...app, build: [{ command: "x" }, { command: "" }] }, /app\.build\[1\]\.command/],
      ["build env", { ...app, build: [{ command: "x", env: () => ({}) }] }, /app\.build\[0\]\.env/],
      ["a build key", { ...app, build: [{ command: "x", ports: [1] }] }, /ports/],
      ["the bridge port variable", { ...app, env: { TAURI_MCP_BRIDGE_PORT: "1" } }, /TAURI_MCP_BRIDGE_PORT.*bridgePort/],
      ["the WebDriver port variable", { ...app, env: { TAURI_WEBDRIVER_PORT: "1" } }, /TAURI_WEBDRIVER_PORT.*bridgePort/],
    ] as const) {
      test(`refuses ${name}`, () => {
        const error = codeOf({ ...base, app: value });
        expect(error).toStartWith("INVALID_CONFIG: ");
        expect(error).toMatch(message);
      });
    }

    test("the bridge host must be 127.0.0.1", () => {
      expect(codeOf({ ...base, app, bridgeHost: "127.0.0.1" })).toBeNull();
      expect(codeOf({ ...base, app, bridgeHost: "localhost" })).toMatch(
        /^INVALID_CONFIG: .*bridgeHost.*127\.0\.0\.1/,
      );
      expect(codeOf({ ...spawn, bridgeHost: "localhost" })).toBeNull();
    });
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

  test("a number given as text is shown with its quotes", () => {
    for (const [options, message] of [
      [{ bridgePort: "9423" }, "tauri({ bridgePort }) must be an integer in 1..65535, got '9423'"],
      [{ readyTimeoutMs: "500" }, "tauri({ readyTimeoutMs }) must be a positive number, got '500'"],
      [{ startTimeoutMs: "500" }, "tauri({ startTimeoutMs }) must be a positive number, got '500'"],
      [{ nodeCap: "800" }, "tauri({ nodeCap }) must be a positive integer, got '800'"],
      [{ nodeCap: Number.NaN }, "tauri({ nodeCap }) must be a positive integer, got NaN"],
      [
        { launch: { command: "bash", ports: ["2446"] } },
        "tauri({ launch.ports }) must be an array of integers in 1..65535, got [ '2446' ]",
      ],
    ] as const) {
      expect(() => resolveTauriOptions({ ...attach, ...options } as never)).toThrow(message);
    }
  });

  test("a ready with a syntax error is refused, in every mode", () => {
    for (const mode of [attach, spawn]) {
      let error: unknown;
      try {
        resolveTauriOptions({ ...mode, ready: "true &&\n  (window.up" });
      } catch (err) {
        error = err;
      }
      expect(error).toMatchObject({ code: "INVALID_CONFIG" });
      expect((error as Error).message).toMatch(
        /^tauri\(\{ ready \}\) has a syntax error in line 2 of the script: .*\n  \(window\.up$/,
      );
    }
    for (const ready of ["await window.up", "true // up", "a, b"]) {
      expect(resolveTauriOptions({ ...attach, ready }).ready).toBe(ready);
    }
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
    ).toThrow(/title is "Sample App", expected "Sample App \(e2e\)"/);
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
    ).toThrow(
      'no window labelled "main" in the app (got other); is the isolated e2e instance running?',
    );
    expect(() => assertE2eWindow([], "main", TITLE)).toThrow(
      /no window labelled "main" in the app \(got none\); the page of the window may not have loaded: .*"devUrl": null.*TAURI_CONFIG$/,
    );
  });
});
