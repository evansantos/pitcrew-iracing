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

/** Whether the fuel numbers have the gray of their labels. */
async function isDimmed(page: Page): Promise<boolean> {
  const [label, number] = (await page.evaluate(
    "['section section dl dt', 'section section dl dd'].map((part) => getComputedStyle(document.querySelector(part)).color)",
  )) as string[];
  return label === number;
}

const OLD_PLAN =
  /Last update (\d+) seconds ago\. The fuel numbers may be out of date\./;

/** The age the fuel card gives an old plan, in seconds. */
async function shownAge(page: Page): Promise<number> {
  return Number(OLD_PLAN.exec((await fuelCard(page).textContent()) ?? "")?.[1]);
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
  // 3.6 laps at 2.5 L leave 31 L of 40. 16.4 laps to go need 41 L, and half a
  // lap in reserve 1.25 L more. 11.25 L is shown rounded up.
  await expectPlan(page, {
    "On board": "31 L",
    "Per lap": "2.5 L",
    "Total fuel to add": "11.3 L",
    "Laps of fuel": "12.4",
    "Can finish": "Needs a stop",
  });
  await capture("needs-a-stop");
  await relay.disconnect();
});

test("the view shows speed, gear, lap, position and the other car", {
  tag: "@watch-speed-position",
}, async ({ page, owner, capture }) => {
  const relay = await openShared(page, owner);
  await relay.driveTo(2.3);
  const view = page.getByRole("region", { name: "Glance" });
  const stat = (label: string) =>
    view
      .locator("dl div")
      .filter({ has: page.getByText(label, { exact: true }) })
      .locator("dd");
  // The fixture drives at 62.4 m/s, which is 224.64 km/h.
  await expect(stat("Speed")).toContainText("225 km/h");
  await expect(stat("Gear")).toHaveText("4");
  await expect(stat("Lap")).toHaveText("2");
  await expect(stat("Position")).toHaveText("P4");
  await expect(view.getByRole("listitem").first()).toContainText("#12");
  await expect(view).not.toContainText("No other drivers");
  await capture("driving");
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
    "Total fuel to add": "11.3 L",
    "Laps of fuel": "12.8",
    "Can finish": "Needs a stop",
  });
  await capture("relay-away");

  await relay.connect();
  await relay.driveTo(4.4);
  await expectPlan(page, {
    "On board": "31.5 L",
    "Per lap": "2.5 L",
    "Total fuel to add": "11.3 L",
    "Laps of fuel": "12.6",
    "Can finish": "Needs a stop",
  });
  await capture("relay-back");
  await relay.disconnect();
});

test("a plan is marked old when no newer one comes, until one does", {
  tag: "@watch-stale-plan",
}, async ({ page, owner, capture }) => {
  const relay = await FakeRelay.start(await owner.pairingCode());
  await relay.connect();
  const link = `/en/view#${await owner.shareCode(relay.sessionId)}`;
  await page.goto(link);
  await relay.driveTo(4.4);
  // 3.4 laps at 2.5 L leave 31.5 L of 40. 16.6 laps to go need 41.5 L.
  const plan = {
    "On board": "31.5 L",
    "Per lap": "2.5 L",
    "Total fuel to add": "11.3 L",
    "Laps of fuel": "12.6",
    "Can finish": "Needs a stop",
  };
  await expectPlan(page, plan);
  await expect(fuelCard(page)).not.toContainText("Last update");
  expect(await isDimmed(page)).toBe(false);

  await relay.disconnect();
  // Nothing tells the page that the relay left. It marks the plan 10 seconds
  // after the last one came, and the numbers stay.
  await expect(fuelCard(page)).toContainText(OLD_PLAN);
  await expectPlan(page, plan);
  expect(await isDimmed(page)).toBe(true);
  await capture("old");

  // Someone who opens the link now is told at once, not 10 seconds from now.
  const late = await page.context().newPage();
  await late.goto(link);
  await expect(fuelCard(late)).toContainText(OLD_PLAN, { timeout: 5_000 });
  await expectPlan(late, plan);
  expect(await isDimmed(late)).toBe(true);
  // Both pages give the same plan the same age, give or take the time between
  // the two looks.
  const age = await shownAge(page);
  const lateAge = await shownAge(late);
  expect(age).toBeGreaterThanOrEqual(10);
  expect(Math.abs(lateAge - age)).toBeLessThanOrEqual(2);

  await relay.connect();
  await relay.driveTo(4.6);
  for (const open of [page, late]) {
    await expect(fuelCard(open)).not.toContainText("Last update");
    // 3.6 laps leave 31 L, and 16.4 laps need 41 L.
    await expectPlan(open, {
      "On board": "31 L",
      "Per lap": "2.5 L",
      "Total fuel to add": "11.3 L",
      "Laps of fuel": "12.4",
      "Can finish": "Needs a stop",
    });
    expect(await isDimmed(open)).toBe(false);
  }
  await capture("cleared");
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
