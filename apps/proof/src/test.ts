import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test as base, expect } from "@playwright/test";
import { type AppDatabase, openDatabase } from "../../server/src/db/client.js";
import {
  createPairingCode,
  createShareLink,
  createUser,
} from "../../server/src/db/records.js";
import { EVIDENCE_DIR } from "./paths.js";

export { expect };

/**
 * What a signed-in owner would have done in the web app. Sign-in needs Clerk
 * keys, which a proof run doesn't have, so these go straight to the database
 * through the server's own record functions. Nothing after them is faked.
 */
export interface Owner {
  pairingCode(): Promise<string>;
  shareCode(sessionId: string): Promise<string>;
}

interface Fixtures {
  owner: Owner;
  /**
   * Saves the page as evidence for this test's feature: a full-page screenshot
   * and, beside it, what a screen reader would find. Fails when the page is
   * wider than the screen, which no check on its words would notice.
   */
  capture: (name: string) => Promise<void>;
}

export const test = base.extend<Fixtures, { database: AppDatabase }>({
  database: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright requires a destructured first argument.
    async ({}, use) => {
      const url = process.env.PROOF_DATABASE_URL;
      if (url === undefined) {
        throw new Error("PROOF_DATABASE_URL is unset: globalSetup did not run");
      }
      const opened = openDatabase(url, 2);
      await use(opened.db);
      await opened.close();
    },
    { scope: "worker" },
  ],

  owner: async ({ database }, use) => {
    const user = await createUser(database, `proof_${randomUUID()}`);
    await use({
      pairingCode: async () =>
        (await createPairingCode(database, user.id)).code,
      shareCode: async (sessionId) =>
        (
          await createShareLink(database, {
            ownerUserId: user.id,
            sessionId,
            expiresAt: new Date(Date.now() + 60 * 60_000),
            maxViewers: 5,
          })
        ).code,
    });
  },

  capture: async ({ page }, use, testInfo) => {
    let count = 0;
    await use(async (name) => {
      count += 1;
      const directory = join(EVIDENCE_DIR, featureIdOf(testInfo.tags));
      mkdirSync(directory, { recursive: true });
      const path = join(directory, `${count}-${name}.png`);
      await page.screenshot({ path, fullPage: true });
      writeFileSync(
        join(directory, `${count}-${name}.txt`),
        `${await page.locator("body").ariaSnapshot()}\n`,
      );
      const overflow = await page.evaluate(
        "document.documentElement.scrollWidth - window.innerWidth",
      );
      expect(overflow, "page is wider than the screen").toBeLessThanOrEqual(0);
      await testInfo.attach(name, { path, contentType: "image/png" });
    });
  },
});

/** Every proof carries one tag: its ID in the feature map. */
export function featureIdOf(tags: readonly string[]): string {
  const [tag, ...rest] = tags;
  if (tag === undefined || rest.length > 0) {
    throw new Error("a proof needs exactly one tag, its feature map ID");
  }
  return tag.replace(/^@/, "");
}
