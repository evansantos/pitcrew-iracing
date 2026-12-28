import type { Page } from "@playwright/test";
import { expect, test } from "../src/test.js";

function sample(page: Page) {
  return page.getByRole("region", { name: "Display sample" });
}

test("home page says what PitCrew is and is not", {
  tag: "@home-read",
}, async ({ page, capture }) => {
  await page.goto("/");
  await expect(page).toHaveURL(/\/en$/);
  await expect(page.getByRole("main")).toContainText(
    "Noncommercial iRacing companion",
  );
  await page.getByRole("link", { name: "Affiliation notice" }).click();
  await expect(page.getByRole("contentinfo")).toBeInViewport();
  await expect(page.getByRole("contentinfo")).toContainText("iRacing");
  await capture("home");
});

test("switching units converts every value and survives a reload", {
  tag: "@home-units",
}, async ({ page, capture }) => {
  await page.goto("/en");
  await expect(sample(page)).toContainText("Fuel: 41.2 L");
  await expect(sample(page)).toContainText("Speed: 224.6 km/h");
  await capture("metric");

  await page.getByRole("button", { name: "Imperial" }).click();
  // 41.2 / 3.785, 62.4 m/s in mph, 32.5 °C in °F, 101.3 kPa in psi.
  await expect(sample(page)).toContainText("Fuel: 10.9 gal");
  await expect(sample(page)).toContainText("Speed: 139.6 mph");
  await expect(sample(page)).toContainText("Track temperature: 90.5 °F");
  await expect(sample(page)).toContainText("Pressure: 14.7 psi");

  await page.reload();
  await expect(page.getByRole("button", { name: "Imperial" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(sample(page)).toContainText("Fuel: 10.9 gal");
  await capture("imperial-after-reload");
});

test("switching to Portuguese translates the page and its numbers", {
  tag: "@home-language",
}, async ({ page, capture }) => {
  await page.goto("/en");
  await page.getByRole("link", { name: "Português (Brasil)" }).click();
  await expect(page).toHaveURL(/\/pt-BR$/);
  await expect(
    page.getByRole("region", { name: "Exemplo de formatação" }),
  ).toContainText("Combustível: 41,2 L");
  await capture("pt-br");
});
