import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  listProcessGroup,
  ProcessGroup,
  type GroupMember,
  type ProcessGroupOptions,
} from "../src/process-group.ts";

const PATH = process.env.PATH ?? "";
/** Version-manager shims of `python3` need HOME besides PATH. */
const BASE_ENV = { PATH, HOME: process.env.HOME ?? "" };
const MODULE = join(import.meta.dir, "../src/process-group.ts");

/** Prints its pid once SIGTERM is ignored. */
const STUBBORN = `
import os, signal, time
signal.signal(signal.SIGTERM, signal.SIG_IGN)
print("stubborn=%d;" % os.getpid(), flush=True)
time.sleep(60)
`;

const WITH_STUBBORN_CHILD = `
import subprocess, sys, time
subprocess.Popen([sys.executable, "-c", ${JSON.stringify(STUBBORN)}])
time.sleep(60)
`;

/** Exits with 7 and leaves a child that holds the output open. */
const LEAVES_CHILD = `
import subprocess, sys
child = subprocess.Popen(["sleep", "60"])
print("child=%d;" % child.pid, flush=True)
sys.exit(7)
`;

/** Exits and leaves a child in another session that holds the output open. */
const LEAVES_ESCAPED = `
import subprocess
child = subprocess.Popen(["sleep", "60"], start_new_session=True)
print("escaped=%d;" % child.pid, flush=True)
`;

const dirs: string[] = [];
const tracked: { pid: number; startTime: string }[] = [];

afterEach(async () => {
  for (const { pid, startTime } of tracked.splice(0)) {
    if (readProcessStartTime(pid) !== startTime) continue;
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
    expect(await waitUntil(() => !running(pid))).toBe(true);
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function readProcessStartTime(pid: number): string | null {
  try {
    const text = execFileSync("ps", ["-p", String(pid), "-o", "lstart="], {
      encoding: "utf8",
    });
    return text.trim() || null;
  } catch {
    return null;
  }
}

function track(pid: number): void {
  const startTime = readProcessStartTime(pid);
  if (startTime !== null) tracked.push({ pid, startTime });
}

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "process-group-")));
  dirs.push(dir);
  return dir;
}

/** False for a zombie too: an orphan may wait a moment to be reaped. */
function running(pid: number): boolean {
  try {
    const stat = execFileSync("ps", ["-p", String(pid), "-o", "stat="], {
      encoding: "utf8",
    });
    return !stat.trim().startsWith("Z");
  } catch {
    return false;
  }
}

async function waitUntil(predicate: () => boolean, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) await Bun.sleep(10);
  return predicate();
}

async function open(
  command: string,
  args: readonly string[],
  extra: Partial<ProcessGroupOptions> = {},
) {
  let text = "";
  const group = await ProcessGroup.spawn({
    command,
    args,
    env: BASE_ENV,
    onOutput: (chunk) => {
      text += chunk;
    },
    ...extra,
  });
  track(group.pid);
  return {
    group,
    output: () => text,
    /** Waits for "<name>=<pid>;" on the output. */
    async printedPid(name: string): Promise<number> {
      const pattern = new RegExp(`${name}=(\\d+);`);
      expect(await waitUntil(() => pattern.test(text))).toBe(true);
      const pid = Number(pattern.exec(text)?.[1]);
      track(pid);
      return pid;
    },
  };
}

const member = (pid: number, startTime: string, zombie = false): GroupMember => ({
  pid,
  startTime,
  zombie,
});

/** A process table the test controls, and a record of the signals sent. */
function fakeTable(initial: readonly GroupMember[] | null) {
  const table = {
    members: initial,
    listings: 0,
    signals: [] as [number, NodeJS.Signals][],
    onKill: (_signal: NodeJS.Signals): void => {},
    listGroup: () => {
      table.listings++;
      return table.members;
    },
    kill: (pid: number, signal: NodeJS.Signals) => {
      table.signals.push([pid, signal]);
      table.onKill(signal);
    },
  };
  return table;
}

const errno = (code: string) => Object.assign(new Error(code), { code });

/** Starting a second test runner is slow on a busy machine. */
const FIXTURE_TIMEOUT_MS = 30_000;

const QUICK = { termTimeoutMs: 150, killTimeoutMs: 150 };

describe("spawn", () => {
  test("a missing command rejects with the system error", async () => {
    await expect(
      ProcessGroup.spawn({ command: "/nonexistent/tool", env: BASE_ENV }),
    ).rejects.toThrow(/\/nonexistent\/tool.*ENOENT/);
  });

  test("a file without execute permission rejects with the system error", async () => {
    const file = join(tempDir(), "tool");
    writeFileSync(file, "#!/bin/sh\n", { mode: 0o644 });
    await expect(
      ProcessGroup.spawn({ command: file, env: BASE_ENV }),
    ).rejects.toThrow(/EACCES/);
  });

  test("the command gets only the given environment, its cwd and literal args", async () => {
    const cwd = tempDir();
    process.env.PROCESS_GROUP_SENTINEL = "leaked";
    try {
      const { group, output } = await open(
        "python3",
        [
          "-c",
          "import os, sys; print(os.environ.get('PROCESS_GROUP_SENTINEL'), os.environ.get('GIVEN'), os.getcwd(), sys.argv[1])",
          "$HOME; a b",
        ],
        { cwd, env: { ...BASE_ENV, GIVEN: "yes" } },
      );
      expect(await group.exit).toEqual({ code: 0, signal: null });
      expect(output()).toBe(`None yes ${cwd} $HOME; a b\n`);
    } finally {
      delete process.env.PROCESS_GROUP_SENTINEL;
    }
  });

  test("characters split between chunks arrive whole on each stream", async () => {
    const { group, output } = await open("python3", [
      "-c",
      `
import os, time
for fd, data in [(1, b"\\xe2\\x96"), (2, b"\\xc3"), (1, b"\\xb6"), (2, b"\\xa9")]:
    os.write(fd, data)
    time.sleep(0.15)
`,
    ]);
    await group.exit;
    expect(output()).toBe("▶é");
  });

  test("output is told apart by stream", async () => {
    const seen = { stdout: "", stderr: "" };
    const { group } = await open(
      "sh",
      ["-c", "echo out; echo err >&2"],
      {
        onOutput: (text, stream) => {
          seen[stream] += text;
        },
      },
    );
    await group.exit;
    expect(seen).toEqual({ stdout: "out\n", stderr: "err\n" });
  });

  test("members are recorded before spawn returns to the caller", async () => {
    const table = fakeTable([member(1000, "ours")]);
    const pending = ProcessGroup.spawn({
      command: "sleep",
      args: ["60"],
      env: BASE_ENV,
      listGroup: table.listGroup,
    });
    const listingsBeforeAwait = table.listings;
    track((await pending).pid);
    expect(listingsBeforeAwait).toBe(1);
  });
});

describe("real groups", () => {
  test("a grandchild that ignores SIGTERM dies with the command", async () => {
    const { group, printedPid } = await open("python3", ["-c", WITH_STUBBORN_CHILD]);
    const grandchild = await printedPid("stubborn");
    expect(running(grandchild)).toBe(true);
    expect(group.alive()).toBe(true);
    expect(
      await group.terminate({ termTimeoutMs: 400, killTimeoutMs: 5_000 }),
    ).toBe("gone");
    expect(running(group.pid)).toBe(false);
    expect(running(grandchild)).toBe(false);
    // SIGTERM came first: only the grandchild needed SIGKILL.
    expect(await group.exit).toEqual({ code: null, signal: "SIGTERM" });
  });

  test("a child left behind by the command is alive and is terminated", async () => {
    const { group, printedPid } = await open("python3", ["-c", LEAVES_CHILD]);
    const child = await printedPid("child");
    const winner = await Promise.race([group.exit, Bun.sleep(3_000)]);
    expect(winner).toEqual({ code: 7, signal: null });
    expect(group.exited).toEqual({ code: 7, signal: null });
    expect(group.alive()).toBe(true);
    expect(
      await group.terminate({ termTimeoutMs: 5_000, killTimeoutMs: 5_000 }),
    ).toBe("gone");
    expect(running(child)).toBe(false);
    expect(group.alive()).toBe(false);
  });

  test("signalNow reaches the whole group", async () => {
    const { group, printedPid } = await open("python3", ["-c", WITH_STUBBORN_CHILD]);
    const grandchild = await printedPid("stubborn");
    expect(group.exited).toBeNull();
    expect(group.signalNow("SIGKILL")).toBe(true);
    expect(await group.exit).toEqual({ code: null, signal: "SIGKILL" });
    expect(await waitUntil(() => !running(grandchild))).toBe(true);
  });

  test("output held by an escaped descendant does not keep the runner alive", async () => {
    const child = Bun.spawn({
      cmd: [
        process.execPath,
        "-e",
        `
import { ProcessGroup } from ${JSON.stringify(MODULE)};
const group = await ProcessGroup.spawn({
  command: "python3",
  args: ["-c", ${JSON.stringify(LEAVES_ESCAPED)}],
  env: { PATH: process.env.PATH, HOME: process.env.HOME },
  onOutput: (text) => process.stdout.write(text),
});
await group.exit;
console.log(await group.terminate({ termTimeoutMs: 1000, killTimeoutMs: 1000 }));
`,
      ],
      stdout: "pipe",
      stderr: "inherit",
    });
    try {
      const code = await Promise.race([child.exited, Bun.sleep(8_000)]);
      expect(code).toBe(0);
    } finally {
      child.kill("SIGKILL");
    }
    const output = await new Response(child.stdout).text();
    const escaped = Number(/escaped=(\d+);/.exec(output)?.[1]);
    track(escaped);
    expect(output).toEndWith("gone\n");
    expect(running(escaped)).toBe(true); // It was still holding the output.
  }, 15_000);

  test("no timer is pending once terminate resolves", async () => {
    const pending = new Set<unknown>();
    const { setTimeout: set, clearTimeout: clear } = globalThis;
    const { group, printedPid } = await open("python3", ["-c", LEAVES_ESCAPED]);
    globalThis.setTimeout = ((run: () => void, ms?: number) => {
      const timer = set(() => {
        pending.delete(timer);
        run();
      }, ms);
      pending.add(timer);
      return timer;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((timer: Timer) => {
      pending.delete(timer);
      clear(timer);
    }) as typeof clearTimeout;
    try {
      while (group.exited === null) await new Promise((r) => setImmediate(r));
      expect(pending.size).toBe(1); // The output is held open: grace running.
      expect(await group.terminate(QUICK)).toBe("gone");
      expect(pending.size).toBe(0);
    } finally {
      globalThis.setTimeout = set;
      globalThis.clearTimeout = clear;
    }
    await printedPid("escaped");
  });
});

describe("proof of identity", () => {
  /** A command that has already exited, with `atExit` recorded. */
  async function exitedGroup(atExit: readonly GroupMember[] | null) {
    const table = fakeTable([member(1000, "ours")]);
    const pending = open("sh", ["-c", "exit 0"], table);
    table.members = atExit;
    const { group } = await pending;
    await group.exit;
    return { group, table };
  }

  test("a group id reused by a stranger is never signalled", async () => {
    const { group, table } = await exitedGroup([member(1000, "ours")]);
    for (const stranger of [member(2000, "other"), member(1000, "other")]) {
      table.members = [stranger];
      expect(group.alive()).toBeNull();
      expect(group.signalNow("SIGTERM")).toBe(false);
      expect(await group.terminate(QUICK)).toBe("unproven");
    }
    expect(table.signals).toEqual([]);
  });

  test("a recorded member proves the group and vouches for new ones", async () => {
    const { group, table } = await exitedGroup([member(1001, "child")]);
    table.members = [member(1001, "child"), member(1002, "late")];
    expect(group.signalNow("SIGTERM")).toBe(true);
    table.members = [member(1002, "late")];
    expect(group.signalNow("SIGTERM")).toBe(true);
    expect(table.signals).toEqual([
      [-group.pid, "SIGTERM"],
      [-group.pid, "SIGTERM"],
    ]);
  });

  test("a stranger that takes the id before SIGKILL is spared", async () => {
    const { group, table } = await exitedGroup([member(1001, "child")]);
    table.onKill = () => {
      table.members = [member(2000, "other")];
    };
    expect(await group.terminate(QUICK)).toBe("unproven");
    expect(table.signals).toEqual([[-group.pid, "SIGTERM"]]);
  });

  test("an unlistable group is unproven after the command exits", async () => {
    const { group, table } = await exitedGroup([member(1000, "ours")]);
    table.members = null;
    expect(group.alive()).toBeNull();
    expect(group.signalNow("SIGTERM")).toBe(false);
    expect(await group.terminate(QUICK)).toBe("unproven");
    expect(table.signals).toEqual([]);
  });

  // Mutation captured: giving up on the first listing that fails, which a busy
  // machine makes common.
  test("a listing that fails for a while does not decide the end", async () => {
    const { group, table } = await exitedGroup([member(1000, "ours")]);
    table.members = null;
    const ending = group.terminate({ termTimeoutMs: 5_000, killTimeoutMs: 100 });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(table.signals).toEqual([]);
    table.members = [];
    expect(await ending).toBe("gone");
    expect(table.signals).toEqual([]);
  });

  // Mutation captured: losing the signal that could not be sent at first.
  test("a group listed again late still gets its SIGTERM, once", async () => {
    const { group, table } = await exitedGroup([member(1000, "ours")]);
    table.members = null;
    const ending = group.terminate({ termTimeoutMs: 5_000, killTimeoutMs: 100 });
    await new Promise((resolve) => setTimeout(resolve, 150));
    table.members = [member(1000, "ours")];
    await new Promise((resolve) => setTimeout(resolve, 350));
    table.members = [];
    expect(await ending).toBe("gone");
    expect(table.signals).toEqual([[-group.pid, "SIGTERM"]]);
  });

  test("an unlistable group is still signalled while the command runs", async () => {
    const table = fakeTable(null);
    const { group } = await open("sleep", ["60"], table);
    expect(group.alive()).toBeNull();
    expect(group.signalNow("SIGTERM")).toBe(true);
    expect(await group.terminate(QUICK)).toBe("unproven");
    expect(table.signals).toEqual([
      [-group.pid, "SIGTERM"],
      [-group.pid, "SIGTERM"],
      [-group.pid, "SIGKILL"],
    ]);
  });

  test("a zombie proves the group but is not alive", async () => {
    const { group, table } = await exitedGroup([member(1000, "ours")]);
    table.members = [member(1000, "ours", true), member(1001, "child")];
    expect(group.alive()).toBe(true);
    table.members = [member(1000, "ours", true)];
    expect(group.alive()).toBe(false);
    expect(await group.terminate(QUICK)).toBe("gone");
    expect(table.signals).toEqual([]);
  });

  test("an emptied group is over for good", async () => {
    const { group, table } = await exitedGroup([member(1000, "ours")]);
    table.members = [];
    expect(group.alive()).toBe(false);
    const { listings } = table;
    table.members = [member(1000, "ours")];
    expect(group.alive()).toBe(false);
    expect(group.signalNow("SIGTERM")).toBe(false);
    expect(await group.terminate(QUICK)).toBe("gone");
    expect(table.listings).toBe(listings);
    expect(table.signals).toEqual([]);
  });

  test("a group empty when the command exits is not listed again", async () => {
    const { group, table } = await exitedGroup([]);
    const { listings } = table;
    table.members = [member(1000, "ours")];
    expect(await group.terminate(QUICK)).toBe("gone");
    expect(table.listings).toBe(listings);
  });

  test("ids up to 1 are refused", async () => {
    const table = fakeTable([member(1000, "ours")]);
    const { group } = await open("sleep", ["60"], table);
    for (const pid of [1, 0, -5]) {
      Object.defineProperty(group, "pid", { value: pid, configurable: true });
      expect(group.signalNow("SIGTERM")).toBe(false);
      expect(await group.terminate(QUICK)).toBe("unproven");
    }
    expect(table.signals).toEqual([]);
  });
});

describe("terminate", () => {
  const running = async () => {
    const table = fakeTable([member(1000, "ours")]);
    const { group } = await open("sleep", ["60"], table);
    return { group, table };
  };

  test("ESRCH is not an error", async () => {
    const { group, table } = await running();
    table.onKill = () => {
      table.members = [member(1000, "ours", true)];
      throw errno("ESRCH");
    };
    expect(await group.terminate(QUICK)).toBe("gone");
    expect(table.signals).toEqual([[-group.pid, "SIGTERM"]]);
  });

  test("an empty listing while the command runs does not end the group", async () => {
    const table = fakeTable([]);
    const { group } = await open("sleep", ["60"], table);
    expect(group.alive()).toBeNull();
    expect(await group.terminate(QUICK)).toBe("unproven");
    expect(table.signals).toEqual([
      [-group.pid, "SIGTERM"],
      [-group.pid, "SIGKILL"],
    ]);
    expect(group.exited).toBeNull();
  });

  test("an empty listing ends the group once the command exits", async () => {
    const { group } = await open("sleep", ["60"], { listGroup: () => [] });
    expect(await group.terminate(QUICK)).toBe("gone");
    expect(group.exited).toEqual({ code: null, signal: "SIGTERM" });
  });

  test("a command that ends in the last wait is gone, not unproven", async () => {
    const { group } = await open("sleep", ["60"], {
      listGroup: () => [],
      kill: (pid, signal) => {
        // Reaches the command just after the last look at the group.
        if (signal === "SIGKILL") setTimeout(() => process.kill(pid, signal), 100);
      },
    });
    expect(
      await group.terminate({ termTimeoutMs: 50, killTimeoutMs: 50 }),
    ).toBe("gone");
  });

  test("a group that ends normally is gone without extra waiting", async () => {
    const { group } = await open("sleep", ["60"]);
    const begun = performance.now();
    expect(
      await group.terminate({ termTimeoutMs: 5_000, killTimeoutMs: 5_000 }),
    ).toBe("gone");
    // Much less than one limit, and enough for a slow computer of CI.
    expect(performance.now() - begun).toBeLessThan(4_000);
  });

  test("EPERM counts as not signalled", async () => {
    const { group, table } = await running();
    table.onKill = () => {
      throw errno("EPERM");
    };
    expect(group.signalNow("SIGTERM")).toBe(false);
    expect(await group.terminate(QUICK)).toBe("survived");
  });

  test("a group alive after SIGKILL survived, within both limits", async () => {
    const { group, table } = await running();
    const sent: number[] = [];
    table.onKill = () => sent.push(performance.now());
    expect(
      await group.terminate({ termTimeoutMs: 300, killTimeoutMs: 150 }),
    ).toBe("survived");
    const end = performance.now();
    expect(table.signals.map(([, signal]) => signal)).toEqual(["SIGTERM", "SIGKILL"]);
    expect(sent[1]! - sent[0]!).toBeGreaterThanOrEqual(295);
    expect(end - sent[1]!).toBeGreaterThanOrEqual(145);
    expect(end - sent[0]!).toBeLessThan(2_000);
  });

  test("concurrent calls share one run; a call after gone does nothing", async () => {
    const { group, table } = await running();
    table.onKill = () => {
      table.members = [member(1000, "ours", true)];
    };
    const first = group.terminate(QUICK);
    expect(group.terminate(QUICK)).toBe(first);
    expect(await first).toBe("gone");
    expect(table.signals).toEqual([[-group.pid, "SIGTERM"]]);
    const { listings } = table;
    table.members = [member(1000, "ours")];
    expect(await group.terminate(QUICK)).toBe("gone");
    expect(table.listings).toBe(listings);
    expect(table.signals).toHaveLength(1);
  });
});

describe("listProcessGroup", () => {
  test("finds a real group and returns [] for one that does not exist", async () => {
    const { group } = await open("sleep", ["60"]);
    const members = listProcessGroup(group.pid);
    expect(members).toEqual([
      { pid: group.pid, startTime: expect.any(String), zombie: false },
    ]);
    expect(listProcessGroup(group.pid)).toEqual(members);
    await group.terminate({ termTimeoutMs: 5_000, killTimeoutMs: 5_000 });
    expect(listProcessGroup(group.pid)).toEqual([]);
  });

  /** Maps a pid to its stat text, or to the code its read fails with. */
  type ProcTable = Record<string, string>;
  interface Fixture {
    /** One table, or one per reading; the last one stays. */
    readonly proc?: ProcTable | readonly ProcTable[];
    /** What signal 0 to the group fails with; without it, somebody is there. */
    readonly signal0?: string;
    /** Shell source of the `ps` on the PATH; without it there is none. */
    readonly ps?: string;
  }

  /** Lists group 50 of each fixture, in one process whose /proc is fake. */
  function listFixtures(...fixtures: Fixture[]): unknown[] {
    const dir = tempDir();
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "ps"),
      `#!/bin/sh\n[ "$LC_ALL" = C ] || exit 9\neval "$PS_FIXTURE"\n`,
      { mode: 0o755 },
    );
    const script = join(dir, "list.test.ts");
    writeFileSync(
      script,
      `
import { mock, test } from "bun:test";
import * as fs from "node:fs";
const real = { ...fs };
let proc, tables;
mock.module("node:fs", () => ({
  ...real,
  existsSync: (path) => path === "/proc/self/stat" ? proc !== undefined : real.existsSync(path),
  readdirSync: (path) => {
    if (path !== "/proc") throw new Error("unexpected " + path);
    proc = tables.length > 1 ? tables.shift() : tables[0];
    return ["self", "meminfo", ...Object.keys(proc)];
  },
  readFileSync: (path) => {
    const text = proc[path.split("/")[2]];
    if (/^E[A-Z]+$/.test(text)) throw Object.assign(new Error(text), { code: text });
    return text;
  },
}));
test("list", async () => {
  const { listProcessGroup } = await import(${JSON.stringify(MODULE)});
  let signal0;
  process.kill = (pid, signal) => {
    if (pid !== -50 || signal !== 0) throw new Error("unexpected signal " + signal + " to " + pid);
    if (signal0) throw Object.assign(new Error(signal0), { code: signal0 });
    return true;
  };
  const results = ${JSON.stringify(fixtures)}.map((fixture) => {
    proc = fixture.proc;
    signal0 = fixture.signal0;
    tables = [fixture.proc].flat();
    process.env.PS_FIXTURE = fixture.ps ?? "";
    process.env.PATH = fixture.ps === undefined ? ${JSON.stringify(dir)} : ${JSON.stringify(bin)};
    return listProcessGroup(50);
  });
  real.writeFileSync(${JSON.stringify(join(dir, "result.json"))}, JSON.stringify(results));
}, ${FIXTURE_TIMEOUT_MS});
`,
    );
    execFileSync(process.execPath, ["test", script], {
      cwd: dir,
      env: { PATH: dir, HOME: dir, TMPDIR: dir },
      stdio: "ignore",
      timeout: FIXTURE_TIMEOUT_MS,
    });
    return JSON.parse(readFileSync(join(dir, "result.json"), "utf8"));
  }

  /** Fields 3 to 24 of /proc/<pid>/stat. */
  const fields = (state: string, pgrp: number, startTime: string, threads = 1) =>
    [state, 1, pgrp, ...Array(14).fill(7), threads, 0, startTime, 8, 9].join(" ");

  test("/proc: names that imitate the fields, zombies, and processes that vanish", () => {
    expect(
      listFixtures({
        proc: {
          "50": `50 (a b) S 1 99 (x) ${fields("S", 50, "111")}\n`,
          "51": `51 (dead) ${fields("Z", 50, "222")}\n`,
          "52": `52 (evil) S 1 50 ) ${fields("S", 99, "333")}\n`,
          "53": "ENOENT",
          "54": "ESRCH",
        },
      }),
    ).toEqual([
      [
        { pid: 50, startTime: "111", zombie: false },
        { pid: 51, startTime: "222", zombie: true },
      ],
    ]);
  }, FIXTURE_TIMEOUT_MS);

  describe("/proc read while processes come and go", () => {
    const child = [{ pid: 51, startTime: "222", zombie: false }];
    const lost = { "50": "ENOENT" };
    const found = { "50": "ENOENT", "51": `51 (child) ${fields("S", 50, "222")}` };
    const zombie = { "49": `49 (z) ${fields("Z", 50, "111")}`, ...lost };
    for (const [name, proc, expected] of [
      ["a child seen in the second reading is listed", [lost, found], child],
      ["a child seen in the third reading is listed", [lost, lost, found], child],
      ["three readings that lose a process are no listing", [lost, lost, lost, found], null],
      ["a reading with only a zombie left is taken again", [zombie, found], child],
      ["an empty reading that lost nothing is final", [{ "9": `9 (x) ${fields("S", 9, "1")}` }, found], []],
    ] as const) {
      test(name, () => {
        expect(listFixtures({ proc })).toEqual([expected]);
      }, FIXTURE_TIMEOUT_MS);
    }

    // Mutations captured: not asking, taking EPERM for nobody, and asking before a child is seen.
    test("when each reading loses a process, the kernel says whether the group is empty", () => {
      expect(
        listFixtures(
          { proc: lost, signal0: "ESRCH" },
          { proc: lost, signal0: "EPERM" },
          { proc: lost },
          { proc: found, signal0: "ESRCH" },
        ),
      ).toEqual([[], null, null, child]);
    }, FIXTURE_TIMEOUT_MS);

    test("a main thread that ended before the others is alive", () => {
      expect(
        listFixtures({ proc: { "50": `50 (a) ${fields("Z", 50, "111", 2)}` } }),
      ).toEqual([[{ pid: 50, startTime: "111", zombie: false }]]);
    }, FIXTURE_TIMEOUT_MS);
  });

  test("/proc: an unreadable or malformed entry makes the listing null", () => {
    const good = `50 (a) ${fields("S", 50, "111")}`;
    expect(
      listFixtures(
        { proc: { "50": good } },
        { proc: { "50": good, "51": "EACCES" } },
        { proc: { "50": good, "51": "51 (cut) S 1" } },
      ),
    ).toEqual([[{ pid: 50, startTime: "111", zombie: false }], null, null]);
  }, FIXTURE_TIMEOUT_MS);

  test("ps: members, zombies and other groups", () => {
    expect(
      listFixtures({
        ps: `echo "   50    50 Ss   Tue Dec  2 14:46:25 2026    "
echo "   51    50 Z    Tue Dec  2 14:46:26 2026    "
echo "   52   500 S    Tue Dec  2 14:46:27 2026    "`,
      }),
    ).toEqual([
      [
        { pid: 50, startTime: "Tue Dec  2 14:46:25 2026", zombie: false },
        { pid: 51, startTime: "Tue Dec  2 14:46:26 2026", zombie: true },
      ],
    ]);
  }, FIXTURE_TIMEOUT_MS);

  test("ps: a missing, failing, empty or malformed listing is null", () => {
    const line = `echo "50 50 S Tue Dec  2 14:46:25 2026"`;
    expect(
      listFixtures(
        { ps: line },
        {},
        { ps: `${line}\nexit 1` },
        { ps: "exit 0" },
        { ps: `${line}\necho "not a process"` },
      ),
    ).toEqual([
      [{ pid: 50, startTime: "Tue Dec  2 14:46:25 2026", zombie: false }],
      null,
      null,
      null,
      null,
    ]);
  }, FIXTURE_TIMEOUT_MS);
});
