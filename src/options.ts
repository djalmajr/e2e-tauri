import { ConfigurationError, EngineError, rejectUnknownKeys } from "e2e/engine";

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
  /** Title that proves the bridge belongs to the isolated e2e instance. */
  readonly expectedTitle: string;
  /**
   * JavaScript expression that is truthy when the page is ready. It is
   * evaluated synchronously: a promise counts as true whatever it resolves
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
  /** `spawn` (default) starts this command; `attach` never touches processes. */
  readonly mode?: TauriEngineMode;
  /** Spawn-mode readiness bound (first Rust build is slow). Default 600000. */
  readonly startTimeoutMs?: number;
  /** Spawn command and its environment. Required when mode is spawn. */
  readonly launch?: TauriLaunchOptions;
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
  "resetOnStart",
] as const;

const LAUNCH_KEYS = [
  "command",
  "args",
  "cwd",
  "env",
  "readyMarker",
  "ports",
] as const;

function isPort(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 65535;
}

function resolveLaunch(
  launch: TauriLaunchOptions | undefined,
): TauriLaunchOptions | undefined {
  if (launch === undefined) return undefined;
  if (launch === null || typeof launch !== "object" || Array.isArray(launch)) {
    throw new ConfigurationError(
      "INVALID_CONFIG",
      "tauri({ launch }) must be an object with a command",
    );
  }
  rejectUnknownKeys("tauri().launch", launch, LAUNCH_KEYS);
  if (typeof launch.command !== "string" || launch.command.trim() === "") {
    throw new ConfigurationError(
      "INVALID_CONFIG",
      "tauri({ launch.command }) must be a non-empty string",
    );
  }
  if (
    launch.args !== undefined &&
    (!Array.isArray(launch.args) ||
      launch.args.some((arg) => typeof arg !== "string"))
  ) {
    throw new ConfigurationError(
      "INVALID_CONFIG",
      "tauri({ launch.args }) must be an array of strings",
    );
  }
  if (launch.cwd !== undefined && typeof launch.cwd !== "string") {
    throw new ConfigurationError(
      "INVALID_CONFIG",
      "tauri({ launch.cwd }) must be a string",
    );
  }
  if (
    launch.env !== undefined &&
    (typeof launch.env !== "object" ||
      launch.env === null ||
      Array.isArray(launch.env) ||
      Object.values(launch.env).some((value) => typeof value !== "string"))
  ) {
    throw new ConfigurationError(
      "INVALID_CONFIG",
      "tauri({ launch.env }) must be a record of strings",
    );
  }
  if (
    launch.readyMarker !== undefined &&
    (typeof launch.readyMarker !== "string" || launch.readyMarker.trim() === "")
  ) {
    throw new ConfigurationError(
      "INVALID_CONFIG",
      "tauri({ launch.readyMarker }) must be a non-empty string",
    );
  }
  if (
    launch.ports !== undefined &&
    (!Array.isArray(launch.ports) || !launch.ports.every(isPort))
  ) {
    throw new ConfigurationError(
      "INVALID_CONFIG",
      "tauri({ launch.ports }) must be an array of integers in 1..65535",
    );
  }
  return {
    command: launch.command,
    ...(launch.args !== undefined ? { args: [...launch.args] } : {}),
    ...(launch.cwd !== undefined ? { cwd: launch.cwd } : {}),
    ...(launch.env !== undefined ? { env: { ...launch.env } } : {}),
    ...(launch.readyMarker !== undefined
      ? { readyMarker: launch.readyMarker }
      : {}),
    ...(launch.ports !== undefined ? { ports: [...launch.ports] } : {}),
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
      `tauri({ bridgePort }) must be an integer in 1..65535, got ${String(options.bridgePort)}`,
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
      `tauri({ readyTimeoutMs }) must be positive, got ${String(options.readyTimeoutMs)}`,
    );
  }
  const nodeCap = options.nodeCap ?? 800;
  if (!Number.isInteger(nodeCap) || nodeCap <= 0) {
    throw new ConfigurationError(
      "INVALID_CONFIG",
      `tauri({ nodeCap }) must be a positive integer, got ${String(options.nodeCap)}`,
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
      `tauri({ startTimeoutMs }) must be positive, got ${String(options.startTimeoutMs)}`,
    );
  }
  const launch = resolveLaunch(options.launch);
  if (mode === "spawn" && launch === undefined) {
    throw new ConfigurationError(
      "INVALID_CONFIG",
      "tauri({ launch }) is required in spawn mode",
    );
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
      `tauri engine: no window labelled "${windowLabel}" on the bridge (got ${windows
        .map((w) => String(w.label))
        .join(", ") || "none"}); is the isolated e2e instance running?`,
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
