import { inspect } from "node:util";
import { ConfigurationError, EngineError, rejectUnknownKeys } from "e2e/engine";
import { expressionError } from "./script.ts";

/** Default port of tauri-plugin-mcp-bridge: the one a hand-run dev app binds. */
export const PLUGIN_DEFAULT_PORT = 9223;
export const DEFAULT_E2E_BRIDGE_PORT = 9323;

export type TauriEngineMode = "spawn" | "attach";

export interface TauriLaunchOptions {
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  /** Text the command prints once the app is up. Default `E2E_TAURI_READY`. */
  readonly readyMarker?: string;
  /**
   * Local ports the command binds besides the bridge, such as a dev
   * server. They must be free again after the command exits, on both
   * `127.0.0.1` and `::1`.
   */
  readonly ports?: readonly number[];
}

export interface TauriCommand {
  readonly command: string;
  readonly args?: readonly string[];
  /** Relative to the project root, which is also the default. */
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
}

export interface TauriAppRun {
  /** Empty directory created for this run, for the app's own data. */
  readonly dataDir: string;
  readonly bridgePort: number;
}

/** An app the engine builds, opens and closes itself. */
export interface TauriAppOptions {
  /** Commands run in order before the app, such as the frontend and cargo builds. */
  readonly build?: readonly TauriCommand[];
  readonly command: string;
  readonly args?: readonly string[];
  /** Relative to the project root, which is also the default. */
  readonly cwd?: string;
  /**
   * Added to the inherited environment. The engine also sets
   * `TAURI_MCP_BRIDGE_PORT`, which the app must pass to the plugin's
   * `base_port`.
   */
  readonly env?:
    | Readonly<Record<string, string>>
    | ((run: TauriAppRun) => Readonly<Record<string, string>>);
  /** Local ports the app or its dev server binds besides the bridge. */
  readonly ports?: readonly number[];
}

export interface TauriAfterReadyContext {
  evalJs(script: string): Promise<unknown>;
  invoke(command: string, args?: Record<string, unknown>): Promise<unknown>;
  /** Aborted when the run is cancelled or the hook's time is up. */
  readonly signal: AbortSignal;
}

export interface TauriEngineOptions {
  readonly bridgeHost?: string;
  readonly bridgePort?: number;
  readonly windowLabel?: string;
  readonly readyTimeoutMs?: number;
  readonly nodeCap?: number;
  /** Title that proves the app is the isolated e2e instance. */
  readonly expectedTitle: string;
  /**
   * JavaScript expression that is truthy when the page is ready. It is
   * evaluated synchronously: a promise is never ready, whatever it resolves
   * to, so asynchronous work belongs in `afterReady`.
   */
  readonly ready: string;
  /**
   * Runs on every fresh page (start, `session.restart` and `session.reset`)
   * once `ready` holds, such as to open a workspace. It has
   * `readyTimeoutMs` to finish, or what is left of the operation's own
   * budget when that is less; a rejection fails with INVALID_STATE and a
   * cancelled run with CANCELLED.
   */
  readonly afterReady?: (page: TauriAfterReadyContext) => Promise<void> | void;
  /** `spawn` (default) starts `launch` or `app`; `attach` never touches processes. */
  readonly mode?: TauriEngineMode;
  /** Spawn-mode readiness bound, builds included. Default 600000. */
  readonly startTimeoutMs?: number;
  /** Command that opens and closes the app. Spawn mode takes this or `app`. */
  readonly launch?: TauriLaunchOptions;
  /** App the engine opens and closes itself. Spawn mode takes this or `launch`. */
  readonly app?: TauriAppOptions;
  /** Clear page storage before the initial reload, when requested. */
  readonly resetOnStart?: boolean;
}

export interface ResolvedTauriOptions {
  readonly bridgeHost: string;
  readonly bridgePort: number;
  readonly windowLabel: string;
  readonly readyTimeoutMs: number;
  readonly nodeCap: number;
  readonly mode: TauriEngineMode;
  readonly startTimeoutMs: number;
  readonly expectedTitle: string;
  readonly ready: string;
  readonly afterReady?: TauriEngineOptions["afterReady"];
  readonly launch?: TauriLaunchOptions;
  readonly app?: TauriAppOptions;
  readonly resetOnStart: boolean;
}

const OPTION_KEYS = [
  "bridgeHost",
  "bridgePort",
  "windowLabel",
  "readyTimeoutMs",
  "nodeCap",
  "expectedTitle",
  "ready",
  "afterReady",
  "mode",
  "startTimeoutMs",
  "launch",
  "app",
  "resetOnStart",
] as const;

const COMMAND_KEYS = ["command", "args", "cwd", "env"] as const;
const LAUNCH_KEYS = [...COMMAND_KEYS, "readyMarker", "ports"] as const;
const APP_KEYS = [...COMMAND_KEYS, "build", "ports"] as const;

/** Variable the app reads to give `tauri-plugin-mcp-bridge` its port. */
export const BRIDGE_PORT_VARIABLE = "TAURI_MCP_BRIDGE_PORT";
/** What gives the test app its port. The first is what the WebDriver plugin reads. */
export const PORT_VARIABLES = ["TAURI_WEBDRIVER_PORT", BRIDGE_PORT_VARIABLE] as const;

/** Why `env` is refused, or `undefined`: the port has one place, `bridgePort`. */
export function portVariableRefusal(env: object): string | undefined {
  const name = PORT_VARIABLES.find((variable) => Object.hasOwn(env, variable));
  return name && `must not set ${name}: the engine sets it from tauri({ bridgePort })`;
}

function isPort(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 65535;
}

export function isStringRecord(
  value: unknown,
): value is Readonly<Record<string, string>> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every((entry) => typeof entry === "string")
  );
}

function invalid(option: string, expected: string): ConfigurationError {
  return new ConfigurationError(
    "INVALID_CONFIG",
    `tauri({ ${option} }) must be ${expected}`,
  );
}

/** Checks and copies what `launch`, `app` and each `build` entry share. */
function resolveCommand(
  name: string,
  value: TauriCommand,
  keys: readonly string[],
  env: unknown,
): TauriCommand {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw invalid(name, "an object with a command");
  }
  rejectUnknownKeys(`tauri().${name}`, value, keys);
  const { command, args, cwd } = value;
  if (typeof command !== "string" || command.trim() === "") {
    throw invalid(`${name}.command`, "a non-empty string");
  }
  if (
    args !== undefined &&
    (!Array.isArray(args) || args.some((arg) => typeof arg !== "string"))
  ) {
    throw invalid(`${name}.args`, "an array of strings");
  }
  if (cwd !== undefined && typeof cwd !== "string") {
    throw invalid(`${name}.cwd`, "a string");
  }
  if (env !== undefined && !isStringRecord(env)) {
    throw invalid(`${name}.env`, "a record of strings");
  }
  return {
    command,
    ...(args !== undefined ? { args: [...args] } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(env !== undefined ? { env: { ...env } } : {}),
  };
}

function resolvePorts(
  name: string,
  ports: readonly number[] | undefined,
): { ports?: readonly number[] } {
  if (ports === undefined) return {};
  if (!Array.isArray(ports) || !ports.every(isPort)) {
    throw invalid(`${name}.ports`, `an array of integers in 1..65535, got ${inspect(ports)}`);
  }
  return { ports: [...ports] };
}

function resolveLaunch(
  launch: TauriLaunchOptions | undefined,
): TauriLaunchOptions | undefined {
  if (launch === undefined) return undefined;
  const command = resolveCommand("launch", launch, LAUNCH_KEYS, launch?.env);
  const { readyMarker } = launch;
  if (
    readyMarker !== undefined &&
    (typeof readyMarker !== "string" || readyMarker.trim() === "")
  ) {
    throw invalid("launch.readyMarker", "a non-empty string");
  }
  return {
    ...command,
    ...(readyMarker !== undefined ? { readyMarker } : {}),
    ...resolvePorts("launch", launch.ports),
  };
}

function resolveApp(
  app: TauriAppOptions | undefined,
): TauriAppOptions | undefined {
  if (app === undefined) return undefined;
  const envOf = typeof app?.env === "function" ? app.env : undefined;
  const command = resolveCommand(
    "app",
    app as TauriCommand,
    APP_KEYS,
    // A function is checked when it runs, in `prepare`.
    envOf === undefined ? app?.env : undefined,
  );
  const refusal = portVariableRefusal(command.env ?? {});
  if (refusal !== undefined) {
    throw new ConfigurationError("INVALID_CONFIG", `tauri({ app.env }) ${refusal}`);
  }
  const { build } = app;
  if (build !== undefined && !Array.isArray(build)) {
    throw invalid("app.build", "an array of commands");
  }
  return {
    ...command,
    ...(envOf !== undefined ? { env: envOf } : {}),
    ...(build !== undefined
      ? {
          build: Array.from(build as readonly TauriCommand[], (entry, index) =>
            resolveCommand(
              `app.build[${index}]`,
              entry,
              COMMAND_KEYS,
              entry?.env,
            ),
          ),
        }
      : {}),
    ...resolvePorts("app", app.ports),
  };
}

export function resolveTauriOptions(
  options: TauriEngineOptions,
): ResolvedTauriOptions {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new ConfigurationError(
      "INVALID_CONFIG",
      "tauri() requires an options object with expectedTitle and ready",
    );
  }
  rejectUnknownKeys("tauri()", options, OPTION_KEYS);
  if (
    typeof options.expectedTitle !== "string" ||
    options.expectedTitle.trim() === ""
  ) {
    throw new ConfigurationError(
      "INVALID_CONFIG",
      "tauri({ expectedTitle }) must be a non-empty string",
    );
  }
  if (typeof options.ready !== "string" || options.ready.trim() === "") {
    throw new ConfigurationError(
      "INVALID_CONFIG",
      "tauri({ ready }) must be a non-empty JavaScript expression",
    );
  }
  const problem = expressionError(options.ready);
  if (problem !== undefined) {
    throw new ConfigurationError("INVALID_CONFIG", `tauri({ ready }) has a ${problem}`);
  }
  if (
    options.afterReady !== undefined &&
    typeof options.afterReady !== "function"
  ) {
    throw new ConfigurationError(
      "INVALID_CONFIG",
      "tauri({ afterReady }) must be a function",
    );
  }
  const bridgePort = options.bridgePort ?? DEFAULT_E2E_BRIDGE_PORT;
  if (!isPort(bridgePort)) {
    throw new ConfigurationError(
      "INVALID_CONFIG",
      `tauri({ bridgePort }) must be an integer in 1..65535, got ${inspect(options.bridgePort)}`,
    );
  }
  if (bridgePort === PLUGIN_DEFAULT_PORT) {
    throw new ConfigurationError(
      "INVALID_CONFIG",
      `tauri({ bridgePort: ${PLUGIN_DEFAULT_PORT} }) is refused: it is the default port of tauri-plugin-mcp-bridge, which the app you run by hand uses; start the e2e instance on another port (default ${DEFAULT_E2E_BRIDGE_PORT})`,
    );
  }
  const bridgeHost = options.bridgeHost ?? "127.0.0.1";
  if (typeof bridgeHost !== "string" || bridgeHost.trim() === "") {
    throw new ConfigurationError(
      "INVALID_CONFIG",
      "tauri({ bridgeHost }) must be a non-empty host",
    );
  }
  const windowLabel = options.windowLabel ?? "main";
  if (typeof windowLabel !== "string" || windowLabel.trim() === "") {
    throw new ConfigurationError(
      "INVALID_CONFIG",
      "tauri({ windowLabel }) must be a non-empty label",
    );
  }
  const readyTimeoutMs = options.readyTimeoutMs ?? 30_000;
  if (!Number.isFinite(readyTimeoutMs) || readyTimeoutMs <= 0) {
    throw new ConfigurationError(
      "INVALID_CONFIG",
      `tauri({ readyTimeoutMs }) must be a positive number, got ${inspect(options.readyTimeoutMs)}`,
    );
  }
  const nodeCap = options.nodeCap ?? 800;
  if (!Number.isInteger(nodeCap) || nodeCap <= 0) {
    throw new ConfigurationError(
      "INVALID_CONFIG",
      `tauri({ nodeCap }) must be a positive integer, got ${inspect(options.nodeCap)}`,
    );
  }
  const mode = options.mode ?? "spawn";
  if (mode !== "spawn" && mode !== "attach") {
    throw new ConfigurationError(
      "INVALID_CONFIG",
      `tauri({ mode }) must be "spawn" or "attach", got ${JSON.stringify(options.mode)}`,
    );
  }
  const startTimeoutMs = options.startTimeoutMs ?? 600_000;
  if (!Number.isFinite(startTimeoutMs) || startTimeoutMs <= 0) {
    throw new ConfigurationError(
      "INVALID_CONFIG",
      `tauri({ startTimeoutMs }) must be a positive number, got ${inspect(options.startTimeoutMs)}`,
    );
  }
  const launch = resolveLaunch(options.launch);
  const app = resolveApp(options.app);
  if (mode === "spawn") {
    if ((launch === undefined) === (app === undefined)) {
      throw new ConfigurationError(
        "INVALID_CONFIG",
        `spawn mode requires exactly one of tauri({ launch }) and tauri({ app }), got ${launch === undefined ? "neither" : "both"}`,
      );
    }
    if (app !== undefined && bridgeHost !== "127.0.0.1") {
      throw new ConfigurationError(
        "INVALID_CONFIG",
        `tauri({ bridgeHost }) must be 127.0.0.1 with tauri({ app }), got ${JSON.stringify(bridgeHost)}`,
      );
    }
  }
  if (
    options.resetOnStart !== undefined &&
    typeof options.resetOnStart !== "boolean"
  ) {
    throw new ConfigurationError(
      "INVALID_CONFIG",
      `tauri({ resetOnStart }) must be a boolean, got ${JSON.stringify(options.resetOnStart)}`,
    );
  }
  return {
    bridgeHost,
    bridgePort,
    windowLabel,
    readyTimeoutMs,
    nodeCap,
    mode,
    startTimeoutMs,
    expectedTitle: options.expectedTitle,
    ready: options.ready,
    ...(options.afterReady !== undefined
      ? { afterReady: options.afterReady }
      : {}),
    ...(launch !== undefined ? { launch } : {}),
    ...(app !== undefined ? { app } : {}),
    resetOnStart: options.resetOnStart ?? false,
  };
}

export interface BridgeWindowInfo {
  readonly label?: unknown;
  readonly title?: unknown;
  readonly url?: unknown;
  readonly focused?: unknown;
  readonly visible?: unknown;
  readonly isMain?: unknown;
  readonly [key: string]: unknown;
}

/** Refuse every window whose title is not the configured isolated title. */
export function assertE2eWindow(
  windows: readonly BridgeWindowInfo[],
  windowLabel: string,
  expectedTitle: string,
): BridgeWindowInfo {
  const win = windows.find((w) => w.label === windowLabel);
  if (win === undefined) {
    throw new EngineError(
      "INVALID_STATE",
      `tauri engine: no window labelled "${windowLabel}" in the app (got ${windows
        .map((w) => String(w.label))
        .join(", ") || "none"}); ${
        windows.length > 0
          ? "is the isolated e2e instance running?"
          : 'the page of the window may not have loaded: tauri.e2e.conf.json needs "devUrl": null, and the build has to get that file by TAURI_CONFIG'
      }`,
      { retryable: false },
    );
  }
  if (win.title !== expectedTitle) {
    throw new EngineError(
      "INVALID_STATE",
      `tauri engine: window "${windowLabel}" title is ${JSON.stringify(win.title)}, expected ${JSON.stringify(
        expectedTitle,
      )}; refusing to drive what is not the isolated e2e instance`,
      { retryable: false },
    );
  }
  return win;
}
