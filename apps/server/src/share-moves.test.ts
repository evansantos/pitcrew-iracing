import type { FastifyBaseLogger } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AppDatabase } from "./db/client.js";
import {
  createSession,
  createShareLink,
  createUser,
  getShareLinkForOwner,
} from "./db/records.js";
import { startTestDatabase } from "./db/test-database.js";
import { ShareLinkMoves } from "./share-moves.js";

const silentLog = {
  warn() {},
  error() {},
} as unknown as FastifyBaseLogger;

describe("moving share links", () => {
  let database: AppDatabase;
  let closeDatabase: () => Promise<void> = async () => {};

  beforeAll(async () => {
    const test = await startTestDatabase();
    database = test.db;
    closeDatabase = test.close;
  }, 120_000);

  afterAll(async () => {
    await closeDatabase();
  });

  async function weekend(subject: string) {
    const owner = await createUser(database, subject);
    const event = async (sessionType: string) =>
      (
        await createSession(database, {
          ownerUserId: owner.id,
          relayDeviceId: null,
          trackName: "Spa",
          carName: "GT3",
          sessionType,
          startedAt: new Date(),
          recordingObjectKey: null,
        })
      ).id;
    const [practice, qualify, race] = [
      await event("practice"),
      await event("qualify"),
      await event("race"),
    ];
    const link = await createShareLink(database, {
      ownerUserId: owner.id,
      sessionId: practice,
      expiresAt: new Date(Date.now() + 60_000),
      maxViewers: 2,
    });
    return { owner, practice, qualify, race, link };
  }

  /** The database, refusing or holding its first update. */
  function faulty(first: () => Promise<void>): AppDatabase {
    let used = false;
    return new Proxy(database, {
      get(target, name, receiver) {
        if (name !== "update" || used) {
          return Reflect.get(target, name, receiver);
        }
        used = true;
        return (table: never) => ({
          set: (values: never) => ({
            where: (where: never) => ({
              returning: async (columns: never) => {
                await first();
                return database
                  .update(table)
                  .set(values)
                  .where(where)
                  .returning(columns);
              },
            }),
          }),
        });
      },
    });
  }

  it("makes a later move wait for a slow earlier one", async () => {
    const { owner, practice, qualify, race, link } = await weekend("moves_a");
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const seen: [string[], string][] = [];
    const done = new Promise<void>((resolve) => {
      const moves = new ShareLinkMoves(
        faulty(() => held),
        silentLog,
        (ids, sessionId) => {
          seen.push([ids, sessionId]);
          if (sessionId === race) {
            resolve();
          }
        },
      );
      moves.move(owner.id, [practice], qualify);
      moves.move(owner.id, [qualify], race);
    });
    setTimeout(release, 50);
    await done;
    expect(seen).toEqual([
      [[link.id], qualify],
      [[link.id], race],
    ]);
    const moved = await getShareLinkForOwner(database, owner.id, link.id);
    expect(moved?.sessionId).toBe(race);
  });

  it("tries again when the database refuses", async () => {
    const { owner, practice, race, link } = await weekend("moves_b");
    await new Promise<void>((resolve) => {
      const moves = new ShareLinkMoves(
        faulty(async () => {
          throw new Error("connection terminated");
        }),
        silentLog,
        () => resolve(),
        [1],
      );
      moves.move(owner.id, [practice], race);
    });
    const moved = await getShareLinkForOwner(database, owner.id, link.id);
    expect(moved?.sessionId).toBe(race);
  });
});
