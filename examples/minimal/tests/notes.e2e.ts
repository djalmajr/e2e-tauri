import { ABSENT, FOUND, SHOW_FRAGMENTS } from "./fragments";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, test as base } from "e2e";
import type { TauriFixtures } from "e2e-tauri";

const test = base.extend<TauriFixtures>();

// One app serves the whole run. Resetting after each test, not before, lets the
// first test see the app as the engine's start left it.
afterEach(async ({ app }) => {
  await app.clearState();
});

// Notes stay on disk between tests, so each test writes one of its own.
const newNote = () => `Buy milk ${randomUUID()}`;

test("starts with the Demo workspace open and the light theme", async ({ screen }) => {
  await expect(screen.getByRole("status")).toHaveText("Workspace: Demo");
  await expect(screen.getByRole("textbox", "New note")).toBeEnabled();
  await expect(screen.getByRole("button", "Add")).toBeEnabled();
  await expect(
    screen.getByRole("button", "Dark theme", { pressed: false }),
  ).toBeVisible();
});

test("the tests act on the window of windowLabel", async ({ tauri }) => {
  // Both windows show the same page: the other tests would pass in the wrong one.
  expect(await tauri.evalJs("window.__TAURI__.window.getCurrentWindow().label")).toBe(
    process.env.E2E_TAURI_WINDOW ?? "main",
  );
});

test("adds a note to the list and to the app's data", async ({
  screen,
  tauri,
}) => {
  const note = newNote();
  await screen.getByRole("textbox", "New note").fill(note);
  await screen.getByRole("button", "Add").tap();

  const notes = screen.getByRole("list", "Notes");
  await expect(
    notes.getByRole("listitem").filter({ hasText: note }),
  ).toHaveCount(1);
  await expect(screen.getByRole("textbox", "New note")).toHaveValue("");
  expect(await tauri.invoke("list_notes")).toContain(note);
});

// The page takes down each event, in order, for a test to read.
const listenTo = (selector: string, types: readonly string[]) => `(() => {
  const seen = document.createElement("p");
  document.querySelector("header").after(seen);
  for (const type of ${JSON.stringify(types)}) {
    document.querySelector(${JSON.stringify(selector)}).addEventListener(type, () => seen.append(type + ". "));
  }
  return "listening";
})()`;

test("focus, typing and clear reach a field as a person's keys do", async ({ screen, tauri }) => {
  await tauri.evalJs(listenTo("#text", ["focus", "keydown", "input", "change"]));
  const field = screen.getByRole("textbox", "New note");
  await field.focus();
  await expect(field).toBeFocused();
  // WebKit repeats the event of the very first focus after the app opens.
  await expect(screen.getByText(/^(focus\. ?)+$/)).toBeVisible();
  // Behind other windows, only WebView2 over WebDriver sees itself as in front.
  if (process.platform === "win32" && process.env.E2E_TAURI_PLUGIN !== "bridge") {
    const inFront = 'document.hasFocus() && document.querySelector("#text").matches(":focus")';
    expect(await tauri.evalJs(inFront)).toBe(true);
  }

  await field.pressSequentially("Hi");
  await expect(field).toHaveValue("Hi");
  await expect(screen.getByText(/focus\. keydown\. input\. keydown\. input\.$/)).toBeVisible();

  await field.clear();
  await expect(field).toHaveValue("");
  await expect(screen.getByText(/keydown\. input\. keydown\. input\. .*input\./)).toBeVisible();
});

test("a double tap is one double click, on an element or at a point", async ({ screen, tauri }) => {
  await tauri.evalJs(listenTo("#theme", ["click", "dblclick"]));
  const theme = screen.getByRole("button", "Dark theme");
  await theme.doubleTap();
  await expect(screen.getByText("click. click. dblclick.", { exact: true })).toBeVisible();

  const box = (await theme.boundingBox())!;
  await screen.doubleTapAt({ x: box.x + box.width / 2, y: box.y + box.height / 2 });
  await expect(
    screen.getByText("click. click. dblclick. click. click. dblclick.", { exact: true }),
  ).toBeVisible();
  // Four clicks: the theme is back to where it was.
  await expect(screen.getByRole("button", "Dark theme", { pressed: false })).toBeVisible();
});

test("the page follows an event sent by the test", async ({ screen, tauri }) => {
  await tauri.emit("workspace-changed", { name: "Travel", notes: ["Pack a coat"] });
  await expect(screen.getByRole("status")).toHaveText("Workspace: Travel");
  await expect(screen.getByRole("list", "Notes").getByRole("listitem")).toHaveText("Pack a coat");
});

test("scripts sent together each get their own answer", async ({ tauri }) => {
  const numbers = Array.from({ length: 200 }, (_, n) => n);
  const answers = await Promise.all(
    numbers.map((n) => tauri.evalJs(`Promise.resolve([${n}, "x".repeat(1_000)])`)),
  );
  expect(answers.map((answer) => (answer as [number])[0])).toEqual(numbers);
});

test("a script can wait for longer than one request, and holds nothing", async ({ tauri }) => {
  const from = Date.now();
  const waiting = tauri.evalJs(`new Promise((done) => setTimeout(done, 6_000, "over"))`);
  expect(Array.isArray(await tauri.invoke("list_notes"))).toBe(true);
  expect(await tauri.evalJs("1 + 1")).toBe(2);
  expect(Date.now() - from).toBeLessThan(4_000);
  expect(await waiting).toBe("over");
  // Nor does it leave something behind that holds the next one.
  const after = Date.now();
  expect(await tauri.evalJs("2 + 2")).toBe(4);
  expect(Date.now() - after).toBeLessThan(2_000);
});

test("a script that fails after a while says its error", async ({ tauri }) => {
  const error = await tauri
    .evalJs(`new Promise((_, fail) => setTimeout(() => fail(new Error("too bad")), 5_000))`)
    .catch((err: Error) => err);
  expect((error as Error).message).toContain("too bad");
});

test("a script with a syntax error fails at once, and says the line", async ({ tauri }) => {
  const from = Date.now();
  const error = await tauri.evalJs("const n = 1;\nn +* 2;").catch((err: Error) => err);
  expect(Date.now() - from).toBeLessThan(1_000);
  expect((error as Error).message).toContain("line 2");
  expect((error as Error).message).toContain("n +* 2;");
});

test("a screenshot shows the page, and nothing of a password", async ({ app, tauri }) => {
  const picture = async (label: string) => readFileSync(await app.screenshot(label));
  // Four places: the page, a component, a frame, and a frame of another origin.
  await tauri.evalJs(`(async () => {
    const field = (id) => '<input id="' + id + '" type="password" style="transition: opacity 5s">';
    document.body.insertAdjacentHTML("beforeend", field("plain") + '<div id="host"></div><iframe id="frame"></iframe>' +
      '<iframe id="other" sandbox srcdoc="<p>one</p>"></iframe>');
    host.attachShadow({ mode: "open" }).innerHTML = field("inside");
    frame.contentDocument.body.innerHTML = field("framed");
    await new Promise((done) => other.addEventListener("load", done, { once: true }));
  })()`);
  const empty = await picture("no password");

  const fields = '[plain, host.shadowRoot.querySelector("input"), frame.contentDocument.querySelector("input")]';
  await tauri.evalJs(`(async () => {
    for (const field of ${fields}) field.value = "a long secret";
    other.srcdoc = "<p>another text</p>";
    await new Promise((done) => other.addEventListener("load", done, { once: true }));
  })()`);
  // Two at once: neither takes what the other hid for how the page is.
  for (const taken of await Promise.all([picture("three passwords"), picture("at once")])) {
    expect(taken.equals(empty)).toBe(true);
  }
  // As if nothing had happened to them.
  const seen = await tauri.evalJs(`[...${fields}, other].map((el) => [getComputedStyle(el).opacity, el.getAttribute("style")])`);
  const field = ["1", "transition: opacity 5s;"];
  expect(seen).toEqual([field, field, field, ["1", null]]);

  for (const index of [0, 1, 2]) {
    await tauri.evalJs(`(${fields}[${index}].type = "text")`);
    expect((await picture("as a text")).equals(empty)).toBe(false);
    await tauri.evalJs(`(${fields}[${index}].type = "password")`);
  }
});

test("a screenshot of a page that changes meanwhile hides what is new, and gives the page back", async ({ app, tauri }) => {
  /** `change` happens as soon as the fields are hidden, the first time only. */
  const during = async (html: string, change: string, setup = "") => {
    await tauri.evalJs(`(() => {
      document.getElementById("box")?.remove();
      const box = document.createElement("div");
      box.id = "box";
      box.innerHTML = '<input id="known" type="password" style="transition-duration: 5s">' + ${JSON.stringify(html)};
      document.body.append(box);
      ${setup}
      window.hid = [];
      new MutationObserver((records) => {
        const first = window.hid.length === 0;
        for (const el of new Set(records.map(({ target }) => target))) {
          if (el.style.cssText.includes("opacity: 0 !important")) window.hid.push(el.id);
        }
        if (first && window.hid.length > 0) { ${change} }
      }).observe(box, { subtree: true, attributeFilter: ["style"] });
    })()`);
    await app.screenshot();
    return tauri.evalJs(`[window.hid.join(" "), getComputedStyle(known).opacity, known.getAttribute("style")]`);
  };
  const add = `box.insertAdjacentHTML("beforeend", '<input id="late" type="password">');`;
  const style = "transition-duration: 5s;";

  expect(await during('<object id="object"></object><embed id="embed">', "")).toEqual(["known object embed", "1", style]);
  expect(await during("", `box.append("more", document.createElement("p"));`)).toEqual(["known", "1", style]);
  expect(await during('<input id="red" type="password">', `red.style.color = "red";`)).toEqual(["known red red", "1", style]);
  expect(await during('<input id="count" type="number">', `count.type = "text";`)).toEqual(["known", "1", style]);
  // Each of these spoils the picture, and another one is taken.
  expect(await during("", add)).toEqual(["known known late", "1", style]);
  expect(await during("", `${add} late.remove();`)).toEqual(["known known", "1", style]);
  expect(await during('<input id="other">', `other.type = "password"; other.type = "text";`)).toEqual(["known known", "1", style]);
  expect(await during('<input id="other">', `other.type = "password"; other.remove();`)).toEqual(["known known", "1", style]);
  expect(await during("", `known.style.opacity = "1"; known.style.setProperty("opacity", "0", "important");`)).toEqual([
    "known known known", "1", style,
  ]);
  const component = `host.attachShadow({ mode: "open" }).innerHTML = '<input type="password">';`;
  expect(await during('<div id="host"></div>', component)).toEqual(["known known", "1", style]);
  const inside = `const form = document.createElement("form"); form.innerHTML = '<input type="password">';`;
  expect(await during("", `${inside} box.append(form); form.remove();`)).toEqual(["known known", "1", style]);
  const root = `host.attachShadow({ mode: "open" });`;
  expect(await during('<div id="host"></div>', `${inside} host.shadowRoot.append(form); form.remove();`, root)).toEqual([
    "known known", "1", style,
  ]);
  // What the app writes meanwhile stays.
  expect(await during("", `known.style.cssText = "color: red";`)).toEqual(["known known", "1", "color: red;"]);
  await during("", `known.style.opacity = "0.5"; known.style.transition = "color 1s";`);
  expect(await tauri.evalJs(`[known.style.opacity, known.style.transitionDuration]`)).toEqual(["0.5", "1s"]);
  // A run that ended in the middle left the field hidden, in an app that stays open.
  await during("", "window.left = window.__e2eTauriHidden;");
  await tauri.evalJs(`(() => {
    window.__e2eTauriHidden = window.left;
    known.style.setProperty("transition", "none", "important");
    known.style.setProperty("opacity", "0", "important");
  })()`);
  await app.screenshot();
  expect(await tauri.evalJs(`[getComputedStyle(known).opacity, known.getAttribute("style")]`)).toEqual(["1", style]);
  // A field that goes away with its frame does not keep the others hidden.
  const fill = `frame.contentDocument.body.innerHTML = '<input type="password">';`;
  expect(await during('<iframe id="frame"></iframe>', "frame.remove();", fill)).toEqual(["known", "1", style]);
});

test("a script that sends its own page away gives its answer first", async ({ tauri }) => {
  // Over the bridge, only macOS takes the answer from the script itself. In the
  // others it is a command of the page, which can be lost with it.
  if (process.env.E2E_TAURI_PLUGIN === "bridge" && process.platform !== "darwin") return;
  for (let times = 1; times <= 5; times++) {
    const answer = await tauri.evalJs(`(() => {
      const times = Number(sessionStorage.getItem("times")) + 1;
      sessionStorage.setItem("times", times);
      location.reload();
      return times;
    })()`);
    expect(answer).toBe(times);
  }
});

test("a restart and a reset come back from a page of another site", async ({ app, screen, tauri }) => {
  // Over the bridge, only macOS takes an answer from a page of another site.
  if (process.env.E2E_TAURI_PLUGIN === "bridge" && process.platform !== "darwin") return;
  const server = createServer((_, response) => {
    response.setHeader("content-type", "text/html");
    response.end("<!doctype html><title>Sign in</title><p>Another site</p>");
  });
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
  try {
    const other = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    const first = await tauri.evalJs("location.href");
    for (const back of [() => app.restart(), () => app.clearState()]) {
      await tauri.evalJs(`(setTimeout(() => { location.href = ${JSON.stringify(other)}; }, 0), 1)`);
      // A read can be lost with the page that leaves, and is made again.
      await expect.poll(() => tauri.evalJs("location.href"), { timeout: 20_000 }).toBe(other);
      await back();
      expect(await tauri.evalJs("location.href")).toBe(first);
      await expect(screen.getByRole("status")).toHaveText("Workspace: Demo");
    }
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

// On macOS, WebKit often loses this answer, and the plugin sends the script again.
test("a script that loads the page again before it answers happens once", async ({ tauri }) => {
  const answer = await tauri
    .evalJs(`(async () => {
      sessionStorage.setItem("times", Number(sessionStorage.getItem("times")) + 1);
      location.reload();
      await new Promise(() => {});
    })()`)
    .then(() => "answered", () => "none");
  expect(answer).toBe("none");
  expect(await tauri.evalJs('sessionStorage.getItem("times")')).toBe("1");
});

// The page can be a title bar shorter than the size asked for, so what counts is
// how much it changes.
test("resize changes the window, and the page follows", async ({ tauri }) => {
  const size = async () => (await tauri.evalJs("[innerWidth, innerHeight]")) as number[];
  const [width, height] = await size();
  try {
    await tauri.resize(620, 540);
    await expect.poll(size).toEqual([width! + 140, height! - 100]);
  } finally {
    // The size in tauri.conf.json.
    await tauri.resize(480, 640);
    await expect.poll(size).toEqual([width, height]);
  }
});

test("what is refused reaches the test", async ({ screen, tauri }) => {
  const refusal = (call: Promise<unknown>) =>
    call.then(() => "accepted", (error: Error) => error.message);
  expect(await refusal(tauri.invoke("add_note", { text: " " }))).toContain("a note needs some text");
  expect(await refusal(tauri.invoke("no_such_command"))).toContain("no_such_command");
  await screen.getByRole("textbox", "New note").focus();
  expect(await refusal(tauri.press("Alt+x"))).toContain("Alt");
});

test("a restart keeps the theme and the notes", async ({ app, screen }) => {
  const note = newNote();
  await screen.getByRole("textbox", "New note").fill(note);
  await screen.getByRole("button", "Add").tap();
  await expect(screen.getByText(note)).toBeVisible();
  await screen.getByRole("button", "Dark theme", { pressed: false }).tap();
  // Only a page that started over loses what was typed and not added.
  const field = screen.getByRole("textbox", "New note");
  await field.fill("A draft");
  await expect(field).toHaveValue("A draft");

  await app.restart();

  await expect(field).toHaveValue("");
  await expect(screen.getByRole("status")).toHaveText("Workspace: Demo");
  await expect(
    screen.getByRole("button", "Dark theme", { pressed: true }),
  ).toBeVisible();
  await expect(screen.getByText(note)).toBeVisible();
});

// `clearState` is the engine's `session.reset`: it clears what the page
// stored, not the app's own files.
test("a reset clears the theme and keeps the notes", async ({
  app,
  screen,
  tauri,
}) => {
  const note = newNote();
  await screen.getByRole("textbox", "New note").fill(note);
  await screen.getByRole("button", "Add").tap();
  await expect(screen.getByText(note)).toBeVisible();
  await screen.getByRole("button", "Dark theme", { pressed: false }).tap();
  await expect(
    screen.getByRole("button", "Dark theme", { pressed: true }),
  ).toBeVisible();

  await app.clearState();

  await expect(screen.getByRole("status")).toHaveText("Workspace: Demo");
  await expect(
    screen.getByRole("button", "Dark theme", { pressed: false }),
  ).toBeVisible();
  await expect(screen.getByText(note)).toBeVisible();
  expect(await tauri.invoke("list_notes")).toContain(note);
});

// An app that saves its state by itself does it until its page is gone.
test("a reset clears what the old page still saves", async ({ app, tauri }) => {
  await tauri.evalJs(`(() => {
    const save = () => { localStorage.setItem("saved", "old"); sessionStorage.setItem("saved", "old"); };
    setInterval(save, 1);
    addEventListener("pagehide", save);
    return "saving";
  })()`);
  await expect.poll(() => tauri.evalJs('localStorage.getItem("saved")')).toBe("old");

  await app.clearState();

  expect(
    await tauri.evalJs('[localStorage.getItem("saved"), sessionStorage.getItem("saved")]'),
  ).toEqual([null, null]);
});

// As when a test ends with its page still loading: the next one starts so.
test("a reset works while the page loads again by itself", async ({ app, screen, tauri }) => {
  for (let times = 0; times < 6; times++) {
    await tauri.evalJs("(setTimeout(() => location.reload(), 0), 1)");
    await app.clearState();
    await expect(screen.getByRole("status")).toHaveText("Workspace: Demo");
  }
});

// The old page is alive until the new one comes, and what it asks for last wins.
test("a reset ends at the first address, also from a page that goes elsewhere", async ({ app, tauri }) => {
  for (const delay of [0, 10, 25, 40]) {
    await tauri.evalJs(`(() => {
      const { replaceState } = history;
      history.replaceState = (...args) => {
        replaceState.apply(history, args);
        setTimeout(() => location.assign("/index.html?elsewhere"), ${delay});
      };
      localStorage.setItem("theme", "dark");
    })()`);
    await app.clearState();
    expect(await tauri.evalJs(`[location.search, localStorage.getItem("theme")]`)).toEqual(["", null]);
  }
});

test("a disabled field takes no action", async ({ screen, tauri }) => {
  await tauri.invoke("close_workspace");
  await expect(screen.getByRole("status")).toHaveText("No workspace open");

  const field = screen.getByRole("textbox", "New note");
  await expect(field).toBeDisabled();
  let refusal: unknown;
  try {
    await field.fill("Too early", { timeout: 1_000 });
  } catch (error) {
    refusal = error;
  }
  expect(String(refusal)).toContain("disabled");
  await expect(field).toHaveValue("");
});

test("a control that is locked for a moment is waited for", async ({ screen, tauri }) => {
  await tauri.evalJs(`document.body.insertAdjacentHTML("beforeend",
    '<button id="send" disabled>Send</button><input id="code" aria-label="Code" value="old" readonly>'), "ready"`);
  const code = screen.getByRole("textbox", "Code");
  expect(await code.fill("new", { timeout: 1_000 }).then(() => "typed", String)).toContain("is read-only");
  await expect(code).toHaveValue("old");
  await tauri.evalJs(`(() => {
    const [send, code] = [document.getElementById("send"), document.getElementById("code")];
    send.addEventListener("click", () => (send.textContent = "Sent"));
    setTimeout(() => (send.disabled = false), 500);
    setTimeout(() => (code.readOnly = false), 1_000);
    return "soon";
  })()`);
  await screen.getByRole("button", "Send").tap();
  await expect(screen.getByRole("button", "Sent")).toBeVisible();
  await code.fill("new");
  await expect(code).toHaveValue("new");
});

test("a field that the page locks as it gets the focus keeps its text, and one it unlocks is filled after a tap", async ({ screen, tauri }) => {
  await tauri.evalJs(`(() => {
    document.body.insertAdjacentHTML("beforeend",
      '<input id="locks" aria-label="Locks" value="old"><input id="unlocks" aria-label="Unlocks" value="old" readonly>');
    for (const id of ["locks", "unlocks"]) {
      const field = document.getElementById(id);
      field.addEventListener("focus", () => (field.readOnly = id === "locks"));
    }
    return "ready";
  })()`);
  const locks = screen.getByRole("textbox", "Locks");
  expect(await locks.fill("new", { timeout: 1_000 }).then(() => "typed", String)).toContain("is read-only");
  await expect(locks).toHaveValue("old");
  const unlocks = screen.getByRole("textbox", "Unlocks");
  expect(await unlocks.fill("new", { timeout: 1_000 }).then(() => "typed", String)).toContain("is read-only");
  await unlocks.tap();
  await unlocks.fill("new");
  await expect(unlocks).toHaveValue("new");
});

test("a field with a picker takes the whole value, or refuses it", async ({ screen, tauri }) => {
  await tauri.evalJs(`(() => {
    document.body.insertAdjacentHTML("beforeend", \`<input type="date" aria-label="Day"><input type="time" aria-label="Hour">
      <input type="color" aria-label="Paint"><input type="range" aria-label="Volume"><output aria-label="Changes"></output>\`);
    const changes = document.querySelector("output[aria-label=Changes]");
    for (const type of ["input", "change"]) {
      document.body.addEventListener(type, (event) => changes.append(type + "=" + event.target.value + " "));
    }
    return "ready";
  })()`);
  const changes = () => tauri.evalJs(`document.querySelector("output[aria-label=Changes]").textContent`);
  let expected = "";
  for (const [label, value] of [["Day", "2026-12-27"], ["Hour", "10:30"], ["Paint", "#ff0000"], ["Volume", "70"]] as const) {
    await screen.getByLabel(label).fill(value);
    expected += `input=${value} change=${value} `;
    expect(await changes()).toBe(expected);
  }
  expect(await screen.getByLabel("Volume").fill("700").then(() => "taken", String)).toContain('its value would be "100"');
  expect(await tauri.evalJs(`document.querySelector("[aria-label=Volume]").value`)).toBe("70");
  expect(await changes()).toBe(expected);
});

test("selectOption chooses in a list, and a tap on an option is refused", async ({ screen, tauri }) => {
  await tauri.evalJs(`(() => {
    document.body.insertAdjacentHTML("beforeend", \`<select aria-label="Colour"><option value="r">Red</option>
      <option value="g">Green</option><option value="b" disabled>Blue</option></select><output aria-label="Changes"></output>\`);
    const changes = document.querySelector("output[aria-label=Changes]");
    for (const type of ["input", "change"]) {
      document.querySelector("select[aria-label=Colour]").addEventListener(type, (event) => changes.append(type + "=" + event.target.value + " "));
    }
    return "ready";
  })()`);
  const colour = screen.getByLabel("Colour");
  const changes = () => tauri.evalJs(`document.querySelector("output[aria-label=Changes]").textContent`);
  await colour.selectOption("Green");
  await colour.selectOption({ value: "g" });
  expect(await changes()).toBe("input=g change=g ");
  const refusal = (action: Promise<unknown>) => action.then(() => "accepted", String);
  expect(await refusal(colour.selectOption("Blue", { timeout: 1_000 }))).toContain('"Blue" that is disabled');
  expect(await refusal(colour.selectOption("Black", { timeout: 1_000 }))).toContain('no option "Black"');
  await tauri.evalJs(`setTimeout(() => document.querySelector("select[aria-label=Colour]").add(new Option("Black", "k")), 500), "soon"`);
  await colour.selectOption("Black");
  await expect(colour).toHaveValue("k");
  await colour.selectOption("Green");
  expect(await refusal(screen.getByRole("option", "Red").tap())).toContain("selectOption");
  expect(await changes()).toBe("input=g change=g input=k change=k input=g change=g ");
});

test("a form is read whatever its fields are named", async ({ screen, tauri }) => {
  await tauri.evalJs(`document.body.insertAdjacentHTML("beforeend",
    '<form aria-label="Booking"><input name="children" aria-label="Children"><input id="hidden" aria-label="Promo code"></form>'), "ready"`);
  await expect(screen.getByRole("form", "Booking")).toBeVisible();
  await screen.getByRole("textbox", "Children").fill("2");
  await tauri.press("Tab");
  await expect(screen.getByRole("textbox", "Promo code")).toBeFocused();
  await expect(screen.getByRole("textbox", "Children")).toHaveValue("2");
});

test("a form that its fieldset disables takes nothing until it is free", async ({ screen, tauri }) => {
  await tauri.evalJs(`document.body.insertAdjacentHTML("beforeend",
    '<fieldset disabled><legend><input aria-label="Of the legend"></legend><input aria-label="City"><button><span>Send</span></button></fieldset>'), "ready"`);
  const city = screen.getByRole("textbox", "City");
  await expect(city).toBeDisabled();
  await expect(screen.getByRole("button", "Send")).toBeDisabled();
  await expect(screen.getByRole("textbox", "Of the legend")).toBeEnabled();
  expect(await city.fill("Too early", { timeout: 1_000 }).then(() => "typed", String)).toContain("disabled");
  expect(await screen.getByText("Send").tap({ timeout: 1_000 }).then(() => "tapped", String)).toContain("disabled");
  await expect(city).toHaveValue("");
  await tauri.evalJs(`document.querySelector("fieldset:disabled").disabled = false, "free"`);
  await city.fill("Recife");
  await expect(city).toHaveValue("Recife");
});

test("what is behind a dialog or inert is out of reach, until it is not", async ({ screen, tauri }) => {
  await tauri.evalJs(`(() => {
    document.body.insertAdjacentHTML("beforeend", \`<button id="under">Under</button>
      <input id="behind" aria-label="Behind" value="old"><output aria-label="Heard"></output>
      <dialog aria-label="Notice"><button>Fine</button></dialog>\`);
    const heard = document.querySelector("output[aria-label=Heard]");
    for (const type of ["click", "keydown", "input"]) {
      for (const id of ["under", "behind"]) {
        document.getElementById(id).addEventListener(type, () => (heard.textContent += type + " "));
      }
    }
    document.querySelector("dialog[aria-label=Notice]").showModal();
    return "ready";
  })()`);
  const under = screen.getByRole("button", "Under");
  const field = screen.getByRole("textbox", "Behind");
  const heard = () => tauri.evalJs(`document.querySelector("output[aria-label=Heard]").textContent`);
  const refusal = (action: Promise<unknown>) =>
    action.then(() => "accepted", (error: unknown) => String(error));

  const timeout = 3_000;
  expect(await refusal(under.tap({ timeout }))).toContain("behind an open modal dialog");
  expect(await refusal(under.press("Enter", { timeout }))).toContain("behind an open modal dialog");
  expect(await refusal(field.fill("new", { timeout }))).toContain("behind an open modal dialog");
  expect(await heard()).toBe("");

  // A page takes a moment to close its dialog, and to give the rest back.
  await tauri.evalJs(`(() => {
    document.getElementById("behind").inert = true;
    setTimeout(() => document.querySelector("dialog[aria-label=Notice]").close(), 300);
    return "closing";
  })()`);
  await under.tap();
  expect(await heard()).toBe("click ");
  expect(await refusal(field.press("x", { timeout }))).toContain("inside an inert subtree");
  await tauri.evalJs(`setTimeout(() => (document.getElementById("behind").inert = false), 300), "soon"`);
  await field.fill("new");
  await expect(field).toHaveValue("new");
});

// Fails when nothing of the window is on the screen: the system then stops the
// page, and whatever waits for an animation waits forever.
test("the page draws its animations during the run", async ({
  screen,
  tauri,
}) => {
  await tauri.evalJs(`(() => {
    const fade = document.body.animate([{ opacity: 0.5 }, { opacity: 1 }], 200);
    fade.finished.then(() => {
      const done = document.createElement("p");
      done.textContent = "Animation finished";
      document.body.append(done);
    });
    return "started";
  })()`);
  await expect(screen.getByText("Animation finished")).toBeVisible();
});

// Menus open, and pages compare taps, by the position of the event.
test("taps carry the position of what they touch", async ({
  screen,
  tauri,
}) => {
  await tauri.evalJs(`(() => {
    const seen = document.createElement("p");
    for (const type of ["pointerdown", "click", "contextmenu"]) {
      document.addEventListener(type, (event) => {
        const { left, right, top, bottom } = event.target.getBoundingClientRect();
        const inside = event.clientX > left && event.clientX < right
          && event.clientY > top && event.clientY < bottom;
        seen.append(type + (inside ? " inside. " : " outside. "));
      });
    }
    document.body.append(seen);
    return "listening";
  })()`);
  const theme = screen.getByRole("button", "Dark theme");
  await theme.tap();
  await theme.secondaryTap();
  await expect(
    screen.getByText("pointerdown inside. click inside. pointerdown inside. contextmenu inside."),
  ).toBeVisible();
  await expect(
    screen.getByRole("button", "Dark theme", { pressed: true }),
  ).toBeVisible();
});

// pageX and offsetX come from the scroll position, which a tap changes.
test("a tap below the fold carries its position in the page", async ({
  screen,
  tauri,
}) => {
  await tauri.evalJs(`(() => {
    const space = document.createElement("div");
    space.style.height = "3000px";
    const button = document.createElement("button");
    button.textContent = "Below the fold";
    button.addEventListener("click", (event) => {
      const { height } = button.getBoundingClientRect();
      const seen = document.createElement("p");
      seen.textContent = [
        scrollY > 0 ? "scrolled" : "not scrolled",
        event.pageY === event.clientY + scrollY ? "right page" : "wrong page",
        event.offsetY > 0 && event.offsetY < height ? "right offset" : "wrong offset",
      ].join(", ");
      button.after(seen);
    });
    document.body.append(space, button);
    return "ready";
  })()`);
  await screen.getByRole("button", "Below the fold").tap();
  await expect(
    screen.getByText("scrolled, right page, right offset"),
  ).toBeVisible();
});

// The page hears of a scroll a moment after it happens. An action that did not
// wait for that would open the menu first, and the scroll would close it.
const places = {
  "the page": "place(document.body);",
  "a frame": `
    const above = document.createElement("div");
    above.style.height = "3000px";
    const frame = document.createElement("iframe");
    document.body.append(above, frame);
    place(frame.contentDocument.body);`,
  "a shadow root": `
    const host = document.createElement("div");
    document.body.append(host);
    const box = document.createElement("div");
    box.style.cssText = "height: 100px; overflow: auto";
    host.attachShadow({ mode: "open" }).append(box);
    place(box);`,
};
const pointerActions = [
  ["tap", "click"],
  ["secondaryTap", "contextmenu"],
  ["hover", "mousemove"],
] as const;
for (const [where, script] of Object.entries(places)) {
  for (const [action, type] of pointerActions) {
    test(`${action} opens a menu that closes on scroll below the fold of ${where}`, async ({
      screen,
      tauri,
    }) => {
      await tauri.evalJs(`(() => {
        const menu = document.createElement("p");
        // In the flow of the page, its text would move the rest, and WebView2
        // scrolls to make up for that.
        menu.style.position = "fixed";
        document.querySelector("header").after(menu);
        function place(parent) {
          const page = parent.ownerDocument;
          const space = page.createElement("div");
          space.style.height = "3000px";
          const item = page.createElement("button");
          item.textContent = "Item with a menu";
          item.addEventListener("${type}", ({ clientY }) => {
            const inside = clientY > 0 && clientY < page.defaultView.innerHeight;
            menu.textContent = inside ? "Open menu" : "Menu out of sight";
            for (const root of [window, page.defaultView, item.getRootNode()]) {
              root.addEventListener("scroll", () => { menu.textContent = "Closed menu"; }, true);
            }
            setTimeout(() => { menu.textContent += ", later"; }, 300);
          }, { once: true });
          parent.append(space, item);
        }
        ${script}
        return "ready";
      })()`);
      await screen.getByRole("button", "Item with a menu")[action]();
      await expect(screen.getByText("Open menu, later")).toHaveCount(1);
    });
  }
}

// A person touches what shows of the item. A scroll would close its menu.
for (const [what, script] of [
  ["an item", 'item.textContent = "Last item"; document.body.append(item);'],
  [
    "an item in a shadow root",
    `
    const host = document.createElement("div");
    item.textContent = "Last item";
    host.attachShadow({ mode: "open" }).append(item);
    document.body.append(host);`,
  ],
  [
    "an item that shows a slot",
    `
    const component = document.createElement("div");
    component.innerHTML = "<span style='display: block; height: 100%'>Last item</span>";
    item.ariaLabel = "Last item";
    item.append(document.createElement("slot"));
    component.attachShadow({ mode: "open" }).append(item);
    document.body.append(component);`,
  ],
] as const) {
  test(`${what} partly outside the window is touched without scrolling`, async ({
    screen,
    tauri,
  }) => {
    await tauri.evalJs(`(() => {
      const item = document.createElement("button");
      item.style.cssText = "position: absolute; padding: 0; height: 60px; top: " + (innerHeight - 20) + "px";
      item.onclick = () => { document.querySelector("header").after("Chosen"); };
      addEventListener("scroll", () => item.remove());
      ${script}
      return "ready";
    })()`);
    await screen.getByRole("button", "Last item").tap();
    expect(await tauri.evalJs('document.body.textContent.includes("Chosen")')).toBe(true);
  });
}

test("a page that grows on scroll still gets the tap inside the window", async ({
  screen,
  tauri,
}) => {
  await tauri.evalJs(`(() => {
    const space = document.createElement("div");
    space.style.height = "3000px";
    const button = document.createElement("button");
    button.textContent = "Moving";
    button.onclick = ({ clientY }) => {
      button.textContent = clientY > 0 && clientY < innerHeight ? "Inside" : "Outside";
    };
    addEventListener("scroll", () => { space.style.height = "5000px"; }, { once: true });
    document.body.append(space, button);
    return "ready";
  })()`);
  await screen.getByRole("button", "Moving").tap();
  await expect(screen.getByRole("button", "Inside")).toBeVisible();
});

test("images are found by their role", async ({ screen, tauri }) => {
  await tauri.evalJs(`(() => {
    const image = new Image(20, 20);
    image.alt = "Logo";
    const chart = document.createElement("div");
    chart.setAttribute("role", "img");
    chart.setAttribute("aria-label", "Chart");
    chart.style.height = "20px";
    document.body.append(image, chart);
    return "ready";
  })()`);
  await expect(screen.getByRole("image", "Logo")).toBeVisible();
  await expect(screen.getByRole("img", "Chart")).toBeVisible();
});

// What a person's keys do in a browser. In each field the caret is at 'at'.
const TYPED: [what: string, html: string, at: number | null, keys: string[], value: string][] = [
  ["a readonly field keeps its text", `<input readonly value="fixed">`, 5, ["a", "Backspace"], "fixed"],
  ["Shift selects", `<input value="abcd">`, 4, ["Shift+ArrowLeft", "Shift+ArrowLeft", "Backspace"], "ab"],
  ["Home goes to the start of the line", `<textarea>one\ntwo</textarea>`, 6, ["Home", "x"], "one\nxtwo"],
  ["Up keeps the column", `<textarea>one\ntwo</textarea>`, 5, ["ArrowUp", "x"], "oxne\ntwo"],
  ["Enter breaks the line", `<textarea>ab</textarea>`, 1, ["Enter"], "a\nb"],
  ["Up goes to the next step from min", `<input type="number" value="5" min="0" max="10" step="2">`, null, ["ArrowUp"], "6"],
  ["Left does not change a number", `<input type="number" value="5">`, null, ["ArrowLeft"], "5"],
  ["Left changes a range", `<input type="range" value="5" max="10">`, null, ["ArrowLeft"], "4"],
];
for (const [what, html, at, keys, value] of TYPED) {
  test(`keys: ${what}`, async ({ screen, tauri }) => {
    await tauri.evalJs(`(() => {
      const box = document.createElement("div");
      box.innerHTML = ${JSON.stringify(html)};
      const field = box.firstElementChild;
      field.id = "typed";
      document.body.append(box);
      field.focus();
      if (${at} !== null) field.setSelectionRange(${at}, ${at});
      return "ready";
    })()`);
    for (const key of keys) await tauri.press(key);
    expect(await tauri.evalJs(`document.querySelector("#typed").value`)).toBe(value);
  });
}

test("a number is filled with its sign and its decimals", async ({ screen, tauri }) => {
  await tauri.evalJs(`(() => {
    document.body.insertAdjacentHTML("beforeend", '<input type="number" step="any" aria-label="Amount" value="5">');
    return "ready";
  })()`);
  const amount = screen.getByRole("spinbutton", "Amount");
  for (const value of ["-1.5", "0.25", "12.50"]) {
    await amount.fill(value);
    await expect(amount).toHaveValue(value);
  }
});

test("Tab stops once in a group of radios, and Escape closes a dialog", async ({ screen, tauri }) => {
  await tauri.evalJs(`(() => {
    document.body.insertAdjacentHTML("beforeend", \`<dialog aria-label="Size">
      <button>First</button>
      <label><input type="radio" name="size">Small</label>
      <label><input type="radio" name="size" checked>Large</label>
      <button>Last</button></dialog>\`);
    document.querySelector("dialog[aria-label=Size]").showModal();
    return "ready";
  })()`);
  await screen.getByRole("button", "First").press("Tab");
  await expect(screen.getByRole("radio", "Large")).toBeFocused();
  await tauri.press("Tab");
  await expect(screen.getByRole("button", "Last")).toBeFocused();
  await tauri.press("Escape");
  await expect(screen.getByRole("dialog", "Size")).toHaveCount(0);
});

test("a tap puts the caret where it is, and two select the word", async ({ screen, tauri }) => {
  await tauri.evalJs(`(() => {
    document.body.insertAdjacentHTML("beforeend",
      '<input id="line" aria-label="Line" value="aaaa bbbb cccc" style="font: 20px monospace; width: 14ch; padding: 0; border: 0">');
    return "ready";
  })()`);
  const line = screen.getByRole("textbox", "Line");
  // The middle of the field is inside the second word.
  await line.tap();
  await tauri.press("X");
  expect(await tauri.evalJs(`document.querySelector("#line").value`)).toMatch(/^aaaa b+Xb+ cccc$/);
  await line.doubleTap();
  await tauri.press("Y");
  expect(await tauri.evalJs(`document.querySelector("#line").value`)).toBe("aaaa Y cccc");
});

test("a tap in an editor puts the caret, and two select the word", async ({ screen, tauri }) => {
  await tauri.evalJs(`(() => {
    document.body.insertAdjacentHTML("beforeend",
      '<div id="editor" contenteditable role="textbox" aria-label="Editor" style="font: 20px monospace; width: 14ch; white-space: nowrap">'
      + '<p data-testid="line">aaaa bb<b>bb</b> cccc</p></div>');
    return "ready";
  })()`);
  // The paragraph is what is under the pointer, and the editor gets the focus.
  const line = screen.getByTestId("line");
  const text = () => tauri.evalJs(`document.querySelector("#editor").textContent.replace(/\\u00a0/g, " ")`);
  await line.tap();
  await expect(screen.getByRole("textbox", "Editor")).toBeFocused();
  await tauri.press("X");
  expect(await text()).toMatch(/^aaaa b+Xb+ cccc$/);
  await line.doubleTap();
  await tauri.press("Y");
  expect(await text()).toBe("aaaa Y cccc");
});

test("fill and clear act on one line of an editor, and on the whole of it", async ({ screen, tauri }) => {
  await tauri.evalJs(`(() => {
    document.body.insertAdjacentHTML("beforeend",
      '<div id="editor" contenteditable role="textbox" aria-label="Editor"><p>one</p><p>two</p><p data-testid="three">three</p>'
      + '<div contenteditable="false">fixed <span contenteditable="true">inside</span></div><p>last</p></div>');
    const editor = document.querySelector("#editor");
    // An editor that keeps the selection by itself, as most do, and hears of it here.
    window.heard = [];
    // CodeMirror takes no selection while the page does not have the focus, as behind other windows.
    document.addEventListener("selectionchange", () => { if (document.hasFocus()) window.selected = String(getSelection()); });
    editor.addEventListener("input", (event) => { if (event.isTrusted) heard.push(event.inputType + ":" + window.selected); });
    return "ready";
  })()`);
  const read = () => tauri.evalJs(`[...document.querySelectorAll("#editor p, #editor span")].map((line) => line.textContent).join("|")`);
  await screen.getByText("one", { exact: true }).tap();
  await screen.getByText("two", { exact: true }).fill("2");
  expect(await read()).toBe("one|2|three|inside|last");
  expect(await tauri.evalJs(`heard[0]`)).toBe("deleteContentBackward:two");
  await expect(screen.getByRole("textbox", "Editor")).toBeFocused();
  await screen.getByText("three", { exact: true }).clear();
  expect(await read()).toBe("one|2||inside|last");
  // To delete in an empty line would join it with the one before.
  const empty = screen.getByTestId("three");
  await empty.clear();
  expect(await read()).toBe("one|2||inside|last");
  await empty.fill("3");
  expect(await read()).toBe("one|2|3|inside|last");
  await screen.getByText("inside", { exact: true }).fill("in");
  expect(await read()).toBe("one|2|3|in|last");
  await screen.getByRole("textbox", "Editor").fill("all");
  expect(await tauri.evalJs(`document.querySelector("#editor").textContent`)).toBe("all");
});

test("an editor that writes the page by itself gets the whole text", async ({ screen, tauri }) => {
  // As Lexical and Slate do: it stops the webview, and writes when the script ends.
  await tauri.evalJs(`(() => {
    document.body.insertAdjacentHTML("beforeend", '<div id="editor" contenteditable role="textbox" aria-label="Editor">old</div>');
    const editor = document.querySelector("#editor");
    editor.addEventListener("beforeinput", (event) => {
      event.preventDefault();
      const text = event.inputType === "insertText" ? editor.textContent + event.data : "";
      queueMicrotask(() => { editor.textContent = text; });
    });
    return "ready";
  })()`);
  const editor = screen.getByRole("textbox", "Editor");
  await editor.fill("new text");
  await expect(editor).toHaveText("new text");
  await tauri.press("!");
  await expect(editor).toHaveText("new text!");
  await editor.clear();
  expect(await tauri.evalJs(`document.querySelector("#editor").textContent`)).toBe("");
});

test("a tap puts the caret in an editor of a web component too", async ({ screen, tauri }) => {
  await tauri.evalJs(`(() => {
    const host = document.createElement("div");
    host.id = "component";
    host.attachShadow({ mode: "open" }).innerHTML =
      '<div contenteditable role="textbox" aria-label="Inside" style="font: 20px monospace; width: 14ch; white-space: nowrap">aaaa bbbb cccc</div>';
    document.body.append(host);
    return "ready";
  })()`);
  const editor = screen.getByRole("textbox", "Inside");
  const text = () => tauri.evalJs(`document.querySelector("#component").shadowRoot.textContent.replace(/\\u00a0/g, " ")`);
  await editor.tap();
  await tauri.press("X");
  expect(await text()).toMatch(/^aaaa b+Xb+ cccc$/);
  await editor.doubleTap();
  await tauri.press("Y");
  expect(await text()).toBe("aaaa Y cccc");
});

test("a tap in a text of many lines puts the caret in the line it touches", async ({ screen, tauri }) => {
  // The text is there before the field is in the page, as a framework does it.
  await tauri.evalJs(`(() => {
    const area = (name) => '<textarea rows="3" aria-label="' + name + '" style="font: 20px monospace; width: 14ch">first\\nsecond\\nthird</textarea>';
    const box = document.createElement("div");
    box.innerHTML = area("In the page") + "<div></div>";
    document.body.append(box);
    box.lastChild.attachShadow({ mode: "open" }).innerHTML = area("In a component");
    return "ready";
  })()`);
  for (const name of ["In the page", "In a component"]) {
    const area = screen.getByRole("textbox", name);
    await area.tap();
    await tauri.press("X");
    await expect(area).toHaveValue(/^first\n(?=.*X)[secondX]+\nthird$/);
  }
});

test("a field that the page locks for a moment gets the whole text", async ({ screen, tauri }) => {
  await tauri.evalJs(`(() => {
    const field = document.createElement("input");
    field.ariaLabel = "Checked";
    field.addEventListener("input", () => {
      field.readOnly = true;
      if (field.value !== "abcd") setTimeout(() => { field.readOnly = false; }, 20);
    });
    document.body.append(field);
    return "ready";
  })()`);
  const field = screen.getByRole("textbox", "Checked");
  await field.fill("abcdef");
  await expect(field).toHaveValue("abcd");
});

test("a field that was typed in sends change when it is left, or with Enter", async ({ screen, tauri }) => {
  await tauri.evalJs(`(() => {
    const box = document.createElement("div");
    box.innerHTML = '<input aria-label="Watched"><button>Elsewhere</button><output></output>';
    const [field, , seen] = box.children;
    for (const type of ["change", "focusout"]) field.addEventListener(type, () => seen.append(type + " " + field.value + ". "));
    document.body.append(box);
    return "ready";
  })()`);
  const field = screen.getByRole("textbox", "Watched");
  await field.fill("one");
  await screen.getByRole("button", "Elsewhere").tap();
  await expect(screen.getByText("change one. focusout one.")).toBeVisible();
  await field.tap();
  await tauri.press("s");
  await tauri.press("Enter");
  await tauri.press("Tab");
  await expect(screen.getByText(/^change one\. focusout one\. change \w+\. focusout \w+\.$/)).toBeVisible();
});

test("a code goes over its fields, one digit in each", async ({ screen, tauri }) => {
  await tauri.evalJs(`(() => {
    const box = document.createElement("div");
    box.innerHTML = [1, 2, 3].map((n) => '<input class="digit" maxlength="1" aria-label="Digit ' + n + '">').join("");
    for (const field of box.children) field.addEventListener("input", () => field.nextElementSibling?.focus());
    document.body.append(box);
    return "ready";
  })()`);
  await screen.getByRole("textbox", "Digit 1").fill("1234");
  for (const [n, digit] of [[1, "1"], [2, "2"], [3, "3"]] as const) {
    await expect(screen.getByRole("textbox", `Digit ${n}`)).toHaveValue(digit);
  }
});

test("a component that keeps the pointer is told when it goes up", async ({ screen, tauri }) => {
  await tauri.evalJs(`(() => {
    const thumb = document.createElement("button");
    thumb.textContent = "Thumb";
    const seen = document.createElement("output");
    thumb.addEventListener("pointerdown", ({ pointerId }) => thumb.setPointerCapture(pointerId));
    for (const type of ["gotpointercapture", "pointerup", "lostpointercapture"]) {
      thumb.addEventListener(type, ({ pointerId }) => seen.append(type + " " + thumb.hasPointerCapture(pointerId) + ". "));
    }
    document.body.append(thumb, seen);
    return "ready";
  })()`);
  await screen.getByRole("button", "Thumb").tap();
  await expect(screen.getByText("gotpointercapture true. pointerup true. lostpointercapture false.")).toBeVisible();
});

test("Escape in a search with text does what the webview does", async ({ screen, tauri }) => {
  await tauri.evalJs(`(() => {
    document.body.insertAdjacentHTML("beforeend",
      '<dialog aria-label="Palette"><input type="search" aria-label="Find" value="abc"></dialog>');
    document.querySelector("dialog[aria-label=Palette]").showModal();
    return "ready";
  })()`);
  await screen.getByRole("searchbox", "Find").press("Escape");
  // WebView2 empties the field first, and the next Escape closes the dialog.
  if (process.platform === "win32") {
    await expect(screen.getByRole("searchbox", "Find")).toHaveValue("");
    await tauri.press("Escape");
  }
  await expect(screen.getByRole("dialog", "Palette")).toHaveCount(0);
});

test("elements have the name and the role they have in a browser", async ({ screen, tauri }) => {
  await tauri.evalJs(SHOW_FRAGMENTS);
  for (const [, role, name] of FOUND) {
    await expect(screen.getByRole(role as never, name, { exact: true })).toHaveCount(1);
  }
  for (const [, role, name] of ABSENT) {
    await expect(screen.getByRole(role as never, name, { exact: true })).toHaveCount(0);
  }
});

test("the screen of an agent says which row is the current one", async ({ screen, tauri }) => {
  await tauri.evalJs(`document.body.insertAdjacentHTML("beforeend",
    '<button aria-current="true">First row</button><button aria-current="false">Second row</button>' +
    '<div aria-current="step"><button>Third row</button></div>'), "ready"`);
  const line = async (name: string) =>
    (await screen.tree()).split("\n").find((text) => text.includes(`button "${name}"`)) ?? "not on the screen";
  expect(await line("First row")).toContain("[selected]");
  expect(await line("Second row")).toMatch(/button "Second row"$/);
  // An element that only holds others is a line of its own, over what it holds.
  expect(await screen.tree()).toMatch(/\[selected\]\n.*button "Third row"/);
  await expect(screen.getByRole("button", "First row", { selected: true })).toHaveCount(0);
});

// What a real Enter does in a WKWebView, for each focused input and its form.
test("Enter submits a form when a real key would", async ({
  screen,
  tauri,
}) => {
  const button = '<button name="save">Save</button>';
  const cases = [
    ['<button type="button" data-testid="field">Plain</button>', "clicked button"],
    ['<input data-testid="field">' + button, "clicked button, submitted by save"],
    ['<input data-testid="field" type="checkbox">' + button, "clicked button, submitted by save"],
    ['<input data-testid="field" type="color">' + button, "clicked input"],
    ['<input data-testid="field" type="file">' + button, "clicked input"],
    ['<input data-testid="field"><button disabled>Save</button>', "nothing"],
    ['<input data-testid="field"><input>', "nothing"],
    ['<input data-testid="field"><input type="date">', "submitted by nothing"],
  ] as const;
  await tauri.evalJs(`(() => {
    const place = document.createElement("div");
    place.id = "place";
    place.addEventListener("click", (event) => {
      place.seen.push("clicked " + event.target.localName);
      if (event.target.localName === "input") event.preventDefault();
    });
    place.addEventListener("submit", (event) => {
      event.preventDefault();
      place.seen.push("submitted by " + (event.submitter?.name ?? "nothing"));
    });
    document.body.append(place);
    return "ready";
  })()`);
  for (const [form, expected] of cases) {
    await tauri.evalJs(`(() => {
      const place = document.getElementById("place");
      place.seen = [];
      place.innerHTML = ${JSON.stringify(`<form>${form}</form>`)};
      return "ready";
    })()`);
    await screen.getByTestId("field").press("Enter");
    const seen = await tauri.evalJs(
      'document.getElementById("place").seen.join(", ") || "nothing"',
    );
    expect(`${form}: ${seen}`).toBe(`${form}: ${expected}`);
  }
});

test("a visible item of a hidden parent is found and gets the focus", async ({
  screen,
  tauri,
}) => {
  await tauri.evalJs(`(() => {
    const row = document.createElement("div");
    row.innerHTML = '<button>First</button><div style="visibility: hidden">'
      + '<button>Unseen</button><button style="visibility: visible">Seen</button></div>';
    document.body.append(row);
    return "ready";
  })()`);
  await expect(screen.getByRole("button", "Unseen")).toHaveCount(0);
  await screen.getByRole("button", "First").press("Tab");
  await expect(screen.getByRole("button", "Seen")).toBeFocused();
});

test("arrow keys and swipe scroll what a person could scroll", async ({
  screen,
  tauri,
}) => {
  await tauri.evalJs(`(() => {
    const box = document.createElement("div");
    box.id = "box";
    box.style.cssText = "height: 60px; overflow: auto";
    box.innerHTML = '<div style="height: 20px"><button>In the box</button><div style="height: 900px"></div></div>';
    document.body.append(box);
    return "ready";
  })()`);
  const scrolled = () => tauri.evalJs('document.getElementById("box").scrollTop');
  const button = screen.getByRole("button", "In the box");
  await button.press("ArrowDown");
  expect(await scrolled()).toBe(40);
  await button.swipe({ direction: "down" });
  expect(await scrolled()).toBe(440);
});

// Pages filter keys by their name or, the older ones, by their codes.
test("a field that takes only digits gets them, and nothing else", async ({
  screen,
  tauri,
}) => {
  await tauri.evalJs(`(() => {
    const filters = {
      onkeydown: [(event) => !/^[a-z]$/.test(event.key), (event) => event.keyCode <= 57],
      onkeypress: [(event) => event.charCode >= 48 && event.charCode <= 57, (event) => event.which <= 57],
    };
    for (const [name, all] of Object.entries(filters)) {
      all.forEach((filter, index) => {
        const field = document.createElement("input");
        field.ariaLabel = name + index;
        field[name] = filter;
        document.body.append(field);
      });
    }
    return "ready";
  })()`);
  for (const name of ["onkeydown0", "onkeydown1", "onkeypress0", "onkeypress1"]) {
    const field = screen.getByRole("textbox", name);
    await field.fill("a1b2");
    await expect(field).toHaveValue("12");
  }
});

test("the spaces of a text do not scroll what is around the field", async ({
  screen,
  tauri,
}) => {
  await tauri.evalJs(`(() => {
    const box = document.createElement("div");
    box.id = "box";
    box.style.cssText = "height: 200px; overflow: auto";
    box.innerHTML = '<input aria-label="Phrase"><div style="height: 900px"></div>';
    document.body.append(box);
    return "ready";
  })()`);
  const field = screen.getByRole("textbox", "Phrase");
  await field.fill("the big red dog");
  await expect(field).toHaveValue("the big red dog");
  // WebKit scrolls with an animation, which takes a few frames to start.
  await new Promise((resolve) => setTimeout(resolve, 400));
  expect(await tauri.evalJs('document.getElementById("box").scrollTop')).toBe(0);
});

test("the first tap blurs nothing, and the next one says where the focus went", async ({
  screen,
  tauri,
}) => {
  await tauri.evalJs(`(() => {
    document.activeElement.blur();
    const row = document.createElement("div");
    row.innerHTML = "<button>One</button><button>Two</button><p></p>";
    document.addEventListener("blur", ({ target, relatedTarget }) => {
      row.lastChild.append(target.textContent + " to " + relatedTarget?.textContent + ". ");
    }, true);
    document.body.append(row);
    return "ready";
  })()`);
  await screen.getByRole("button", "One").tap();
  await screen.getByRole("button", "Two").tap();
  await expect(screen.getByText("One to Two.")).toHaveText("One to Two.");
});

for (const style of [
  "border: 10px solid",
  "border: 0; padding: 40px",
  "border: 3px solid; padding: 20px; transform: scale(0.5); transform-origin: 0 0",
]) {
  test(`an element of a frame is where it is drawn, with ${style}`, async ({
    screen,
    tauri,
  }) => {
    await tauri.evalJs(`(() => {
      const frame = document.createElement("iframe");
      frame.style.cssText = ${JSON.stringify(style)};
      frame.addEventListener("mouseenter", ({ clientX, clientY }) => { window.entered = [clientX, clientY]; });
      document.querySelector("header").after(frame);
      frame.contentDocument.body.innerHTML =
        '<button style="position: absolute; left: 100px; top: 20px; width: 80px; height: 40px">Framed</button>';
      return "ready";
    })()`);
    const button = screen.getByRole("button", "Framed");
    await button.hover();
    const box = (await button.boundingBox())!;
    const [x, y] = (await tauri.evalJs("window.entered")) as [number, number];
    expect(Math.abs(x - (box.x + box.width / 2))).toBeLessThan(1.5);
    expect(Math.abs(y - (box.y + box.height / 2))).toBeLessThan(1.5);
    // From what WebKit says of the frame and of the button in it.
    const expected = await tauri.evalJs(`(() => {
      const frame = document.querySelector("iframe");
      const inner = frame.contentDocument.querySelector("button").getBoundingClientRect();
      const range = frame.getBoundingClientRect();
      const scale = range.width / frame.offsetWidth;
      const style = getComputedStyle(frame);
      return [
        range.x + (frame.clientLeft + parseFloat(style.paddingLeft) + inner.x) * scale,
        range.y + (frame.clientTop + parseFloat(style.paddingTop) + inner.y) * scale,
        inner.width * scale,
      ].map(Math.round);
    })()`);
    expect([box.x, box.y, box.width]).toEqual(expected);
  });
}

test("text directly in the body is found", async ({ screen, tauri }) => {
  await tauri.evalJs('document.body.append("Bare words"), "ready"');
  await expect(screen.getByText("Bare words")).toBeVisible();
  await expect(screen.getByRole("status")).toHaveText("Workspace: Demo");
});

test("the text of an element is all it shows, and queries find where it is", async ({
  screen,
  tauri,
}) => {
  await tauri.evalJs(`(() => {
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.innerHTML = "<p>1 item · <b>300.0 KB</b></p><p>Accept?</p>"
      + '<p style="display: none">Later</p><button><span>Save</span></button>';
    document.body.append(dialog);
    return "ready";
  })()`);
  const dialog = screen.getByRole("dialog");
  await expect(dialog).toHaveText("1 item · 300.0 KB Accept? Save");
  await expect(dialog).toContainText("1 item · 300.0 KB");
  await expect(dialog.getByRole("button", "Save")).toHaveText("Save");
  await expect(dialog.getByText("300.0 KB")).toHaveCount(1);
});

for (const kind of ["restart", "clearState"] as const) {
  test(`${kind} opens the page at its first address`, async ({ app, screen, tauri }) => {
    // A page that says it was opened elsewhere would be loaded twice.
    const openedAt = "performance.getEntriesByType('navigation')[0].name";
    const before = await tauri.evalJs(openedAt);
    const first = await tauri.evalJs("location.href");
    await tauri.evalJs(`(() => { history.pushState({ open: 1 }, "", "?panel=settings#top"); return "ready"; })()`);
    expect(await tauri.evalJs("location.href")).not.toBe(first);
    await app[kind]();
    expect(await tauri.evalJs("location.href")).toBe(first);
    expect(await tauri.evalJs("history.state")).toBe(null);
    expect(await tauri.evalJs(openedAt)).toBe(before);
    await expect(screen.getByRole("status")).toHaveText("Workspace: Demo");
  });
}

test("a tap at a point outside a dialog closes it, and Tab stays inside", async ({
  screen,
  tauri,
}) => {
  await tauri.evalJs(`(() => {
    const dialog = document.createElement("dialog");
    dialog.setAttribute("aria-label", "Settings");
    dialog.tabIndex = -1;
    dialog.innerHTML = "<p>Pick one</p><button>First</button><button>Second</button><output>Saved</output>";
    dialog.addEventListener("click", (event) => {
      const box = dialog.getBoundingClientRect();
      if (event.clientX < box.left || event.clientY < box.top) dialog.close();
    });
    document.body.append(dialog);
    dialog.showModal();
    dialog.focus();
    return "ready";
  })()`);
  const dialog = screen.getByRole("dialog", "Settings");
  await expect(dialog.getByRole("status")).toHaveText("Saved");
  await tauri.press("Shift+Tab");
  await expect(dialog.getByRole("button", "Second")).toBeFocused();
  await tauri.evalJs(`document.querySelector("dialog").focus(), "ready"`);
  await tauri.press("Tab");
  await expect(dialog.getByRole("button", "First")).toBeFocused();
  await tauri.press("Tab");
  await expect(dialog.getByRole("button", "Second")).toBeFocused();
  await dialog.getByText("Pick one").tap({ position: { x: 2, y: 2 } });
  await expect(dialog).toBeVisible();
  await screen.tapAt({ x: 3, y: 3 });
  await expect(dialog).toBeHidden();
});

test("Tab goes to the dialog on top when nothing has the focus", async ({ screen, tauri }) => {
  await tauri.evalJs(`(() => {
    const [top, below] = ["Top", "Below"].map((name) => {
      const dialog = document.createElement("dialog");
      dialog.innerHTML = "<button>" + name + "</button>";
      document.body.append(dialog);
      return dialog;
    });
    below.showModal();
    top.showModal();
    document.activeElement.blur();
    return "ready";
  })()`);
  await tauri.press("Tab");
  await expect(screen.getByRole("button", "Top")).toBeFocused();
});

test("Tab goes into a dialog that lets the pointer through when nothing has the focus", async ({
  screen,
  tauri,
}) => {
  await tauri.evalJs(`(() => {
    const dialog = document.createElement("dialog");
    dialog.style.cssText = "width: 100vw; height: 100vh; max-width: none; max-height: none; border: 0; padding: 0; pointer-events: none";
    dialog.innerHTML = '<div style="pointer-events: auto; width: 150px"><button>First</button><button>Last</button></div>';
    document.body.append(dialog);
    dialog.showModal();
    document.activeElement.blur();
    return "ready";
  })()`);
  await tauri.press("Tab");
  await expect(screen.getByRole("button", "First")).toBeFocused();
  await tauri.evalJs(`document.activeElement.blur(), "ready"`);
  await tauri.press("Shift+Tab");
  await expect(screen.getByRole("button", "Last")).toBeFocused();
});

for (const [kind, open] of [["popover", "showPopover"], ["modal dialog", "showModal"]] as const) {
  test(`an open ${kind} is found inside an element that is transparent`, async ({ screen, tauri }) => {
    await tauri.evalJs(`(() => {
      const actions = document.createElement("div");
      actions.style.opacity = "0";
      actions.innerHTML = '<button>Unseen</button><${kind === "popover" ? "div popover" : "dialog"} id="menu"><button>Rename</button></${kind === "popover" ? "div" : "dialog"}>';
      document.body.append(actions);
      const menu = document.getElementById("menu");
      menu.querySelector("button").addEventListener("click", ({ target }) => { target.textContent = "Renamed"; });
      menu.${open}();
      return "ready";
    })()`);
    await expect(screen.getByRole("button", "Unseen")).toBeHidden();
    await screen.getByRole("button", "Rename").tap();
    await expect(screen.getByRole("button", "Renamed")).toBeVisible();
    await tauri.evalJs(`document.getElementById("menu").${open === "showModal" ? "close" : "hidePopover"}(), "ready"`);
    await expect(screen.getByRole("button", "Renamed")).toBeHidden();
  });
}

for (const place of ["shadow root", "frame"]) {
  test(`a tap at a point reaches a button in a ${place}`, async ({ screen, tauri }) => {
    await tauri.evalJs(`(() => {
      const host = document.createElement(${JSON.stringify(place === "frame" ? "iframe" : "div")});
      host.style.cssText = "display: block; border: 5px solid; padding: 10px";
      document.querySelector("header").after(host);
      const root = host.contentDocument?.body ?? host.attachShadow({ mode: "open" });
      root.innerHTML = "<button>Inside</button>";
      root.querySelector("button").addEventListener("click", ({ target }) => { target.textContent = "Tapped"; });
      return "ready";
    })()`);
    const box = (await screen.getByRole("button", "Inside").boundingBox())!;
    await screen.tapAt({ x: box.x + 4, y: box.y + 4 });
    await expect(screen.getByRole("button", "Tapped")).toBeVisible();
  });
}

test("keys reach a field in a shadow root", async ({ screen, tauri }) => {
  await tauri.evalJs(`(() => {
    const host = document.createElement("div");
    host.attachShadow({ mode: "open" }).innerHTML = '<input aria-label="Inner"><button>Next</button>';
    document.querySelector("header").after(host);
    return "ready";
  })()`);
  const field = screen.getByRole("textbox", "Inner");
  await field.tap();
  await tauri.press("x");
  await expect(field).toHaveValue("x");
  await tauri.press("Tab");
  await expect(screen.getByRole("button", "Next")).toBeFocused();
});

test("a position is tapped below the fold of a page with smooth scrolling", async ({
  screen,
  tauri,
}) => {
  await tauri.evalJs(`(() => {
    document.documentElement.style.scrollBehavior = "smooth";
    const button = document.createElement("button");
    button.style.cssText = "display: block; margin: 3000px 0";
    button.textContent = "Far";
    button.addEventListener("click", () => { button.textContent = "Tapped"; });
    document.body.append(button);
    return "ready";
  })()`);
  await screen.getByRole("button", "Far").tap({ position: { x: 5, y: 5 } });
  await expect(screen.getByRole("button", "Tapped")).toBeVisible();
});

test("an assertion outlasts a page that is busy for longer than one read", async ({
  screen,
  tauri,
}) => {
  await tauri.evalJs(`(() => {
    setTimeout(() => {
      const end = Date.now() + 6000;
      while (Date.now() < end);
      document.body.append("Done at last");
    }, 200);
    return "ready";
  })()`);
  await expect(screen.getByText("Done at last")).toBeVisible({ timeout: 20_000 });
});
