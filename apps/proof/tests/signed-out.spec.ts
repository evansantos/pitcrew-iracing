import { expect, test } from "../src/test.js";

test("the sessions page asks a signed-out visitor to sign in", {
  tag: "@sessions-signed-out",
}, async ({ page, capture }) => {
  await page.goto("/en");
  await page.getByRole("link", { name: "Sessions" }).click();
  await expect(page).toHaveURL(/\/en\/sessions$/);
  await expect(page.getByRole("main")).toContainText(
    "Sign in to see your sessions.",
  );
  await capture("sessions");
});

test("the relay page asks a signed-out visitor to sign in", {
  tag: "@relay-signed-out",
}, async ({ page, capture }) => {
  await page.goto("/en");
  await page.getByRole("link", { name: "Relay" }).click();
  await expect(page).toHaveURL(/\/en\/relay$/);
  await expect(page.getByRole("main")).toContainText(
    "Sign in to pair a relay.",
  );
  await capture("relay");
});
