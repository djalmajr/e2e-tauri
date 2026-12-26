import { expect, test } from "e2e";

test("asks for a heading that is not there", async ({ screen }) => {
  await expect(screen.getByRole("heading", "Nowhere")).toBeVisible({ timeout: 500 });
});
