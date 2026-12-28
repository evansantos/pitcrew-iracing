import type { Page } from "@playwright/test";
import { FakeRelay } from "../src/relay.js";
import { expect, type Owner, test } from "../src/test.js";

// The shared view is built for a phone, so that is where it is proven.
test.use({ viewport: { width: 390, height: 844 } });

function fuelCard(page: Page) {
  return page.getByRole("region", { name: "Fuel" });
}

/** Checks the fuel card against a full set of numbers worked out by hand. */
async function expectPlan(
  page: Page,
  plan: Record<
    | "On board"
    | "Per lap"
    | "Total fuel to add"
    | "Laps of fuel"
    | "Can finish",
    string
  >,
) {
  for (const [label, value] of Object.entries(plan)) {
    await expect(
      fuelCard(page)
        .locator("div")
        .filter({ has: page.getByText(label, { exact: true }) })
        .locator("dd")
        .last(),
      label,
    ).toHaveText(value);
  }
}

async function openShared(page: Page, owner: Owner) {
  const relay = await FakeRelay.start(await owner.pairingCode());
  await relay.connect();
  await page.goto(`/en/view#${await owner.shareCode(relay.sessionId)}`);
  return relay;
}

test("a share link opens the driver's session without an account", {
  tag: "@watch-open",
}, async ({ page, owner, capture }) => {
  const relay = await openShared(page, owner);
  await relay.driveTo(1.2);
  const view = page.getByRole("region", { name: "Glance" });
  await expect(view.getByRole("heading", { level: 2 }).first()).toHaveText(
    "PitCrew Dev",
  );
  await expect(view).toContainText("Summit Circuit · Test GT3");
  await expect(view).toContainText("Read-only.");
  await expect(fuelCard(page)).toContainText(
    "Not enough laps yet for a fuel plan.",
  );
  await capture("first-lap");
  await relay.disconnect();
});

test("the status line stops waiting once the car sends data", {
  tag: "@watch-status-line",
}, async ({ page, owner, capture }) => {
  const relay = await openShared(page, owner);
  const view = page.getByRole("region", { name: "Glance" });
  // The driver's name comes from session info, so that has arrived. No frame
  // has been sent, so there is nothing about the car to show yet.
  await expect(view.getByRole("heading", { level: 2 }).first()).toHaveText(
    "PitCrew Dev",
  );
  await expect(view.getByRole("status")).toHaveText(
    "Connected. Waiting for data from the relay…",
  );
  await capture("waiting");

  await relay.driveTo(1.2);
  // 0.2 laps at 2.5 L leave 39.5 L of 40. Too early for a plan, but it is data.
  await expect(fuelCard(page)).toContainText("39.5 L");
  await expect(fuelCard(page)).toContainText(
    "Not enough laps yet for a fuel plan.",
  );
  await expect(view.getByRole("status")).toBeEmpty();
  await capture("receiving");
  await relay.disconnect();
});

test("the fuel card gives the right plan after three clean laps", {
  tag: "@watch-fuel-plan",
}, async ({ page, owner, capture }) => {
  const relay = await openShared(page, owner);
  await relay.driveTo(4.6);
  // 3.6 laps at 2.5 L leave 31 L of 40. 16.4 laps to go need 41 L.
  await expectPlan(page, {
    "On board": "31 L",
    "Per lap": "2.5 L",
    "Total fuel to add": "10 L",
    "Laps of fuel": "12.4",
    "Can finish": "Needs a stop",
  });
  await capture("needs-a-stop");
  await relay.disconnect();
});

test("the plan survives the relay dropping out mid-lap", {
  tag: "@watch-relay-drop",
}, async ({ page, owner, capture }) => {
  const relay = await openShared(page, owner);
  await relay.driveTo(4.2);
  await relay.disconnect();
  // Still shown while the relay is away: 32 L, and 16.8 laps need 42 L.
  await expectPlan(page, {
    "On board": "32 L",
    "Per lap": "2.5 L",
    "Total fuel to add": "10 L",
    "Laps of fuel": "12.8",
    "Can finish": "Needs a stop",
  });
  await capture("relay-away");

  await relay.connect();
  await relay.driveTo(4.4);
  await expectPlan(page, {
    "On board": "31.5 L",
    "Per lap": "2.5 L",
    "Total fuel to add": "10 L",
    "Laps of fuel": "12.6",
    "Can finish": "Needs a stop",
  });
  await capture("relay-back");
  await relay.disconnect();
});

test("a pit stop clears the plan, then two clean laps bring it back", {
  tag: "@watch-pit-stop",
}, async ({ page, owner, capture }) => {
  const relay = await openShared(page, owner);
  await relay.driveTo(5.5);
  // The new stint has no clean lap yet, so the card must not guess.
  await expect(fuelCard(page)).toContainText(
    "Not enough laps yet for a fuel plan.",
  );
  await expect(fuelCard(page)).toContainText("40.8 L");
  await capture("after-the-stop");

  await relay.driveTo(8.6);
  // 7.6 laps used 19 L of 40 + 12, so 33 L. 12.4 laps to go need 31 L.
  await expectPlan(page, {
    "On board": "33 L",
    "Per lap": "2.5 L",
    "Total fuel to add": "0 L",
    "Laps of fuel": "13.2",
    "Can finish": "Yes",
  });
  await capture("can-finish");
  await relay.disconnect();
});

test("a wrong share code says the session wasn't found", {
  tag: "@watch-wrong-code",
}, async ({ page, capture }) => {
  await page.goto("/en/view#ZZZZZZ");
  await expect(
    page.getByRole("alert").filter({ hasText: "This session wasn't found." }),
  ).toBeVisible();
  await capture("not-found");
});
