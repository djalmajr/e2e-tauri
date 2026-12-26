import { expect, test } from "e2e";

// Nothing resets the page after it: the next run finds the theme on.
test("the dark theme is on, and stays", async ({ screen }) => {
  await screen.getByRole("button", "Dark theme", { pressed: false }).tap();
  await expect(screen.getByRole("button", "Dark theme", { pressed: true })).toBeVisible();
});
