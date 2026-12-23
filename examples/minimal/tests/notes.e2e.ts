import { randomUUID } from "node:crypto";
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
    screen.getByText("pointerdown inside. click inside. contextmenu inside."),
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

// The page hears of a scroll a moment after it happens. A secondary tap that
// scrolled would open the menu first, and the scroll would close it.
test("a menu that closes on scroll stays open below the fold", async ({
  screen,
  tauri,
}) => {
  await tauri.evalJs(`(() => {
    const space = document.createElement("div");
    space.style.height = "3000px";
    const item = document.createElement("button");
    item.textContent = "Item with a menu";
    item.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      const menu = document.createElement("p");
      menu.textContent = "Open menu";
      item.after(menu);
      addEventListener("scroll", () => { menu.textContent = "Closed menu"; }, { once: true });
      setTimeout(() => { menu.textContent += ", half a second later"; }, 500);
    });
    document.body.append(space, item);
    return "ready";
  })()`);
  await screen.getByRole("button", "Item with a menu").secondaryTap();
  await expect(
    screen.getByText("Open menu, half a second later"),
  ).toBeVisible();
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

// What a real Enter does in a WKWebView, for each focused input and its form.
test("Enter submits a form when a real key would", async ({
  screen,
  tauri,
}) => {
  const button = '<button name="save">Save</button>';
  const cases = [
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
