import type { FastifyBaseLogger } from "fastify";
import type { AppDatabase } from "./db/client.js";
import { moveShareLinks } from "./db/records.js";

/** Waits between tries when the database refuses a move. */
const RETRY_MS = [500, 1_000, 2_000, 5_000, 10_000, 15_000];

/**
 * Moves an owner's share links to the next event, one move at a time. Practice
 * can turn into qualifying and the race within a second, and a later move must
 * find the links where the one before it put them.
 */
export class ShareLinkMoves {
  private readonly tails = new Map<string, Promise<void>>();
  private closed = false;

  constructor(
    private readonly db: AppDatabase,
    private readonly log: FastifyBaseLogger,
    /** Told which links moved, so spectators already watching move too. */
    private readonly onMoved: (linkIds: string[], sessionId: string) => void,
    private readonly retryMs: readonly number[] = RETRY_MS,
  ) {}

  move(ownerUserId: string, from: string[], toSessionId: string): void {
    const previous = this.tails.get(ownerUserId) ?? Promise.resolve();
    const next = previous.then(() => this.run(ownerUserId, from, toSessionId));
    this.tails.set(ownerUserId, next);
    void next.then(() => {
      if (this.tails.get(ownerUserId) === next) {
        this.tails.delete(ownerUserId);
      }
    });
  }

  /** Stops retrying, for shutdown. */
  close(): void {
    this.closed = true;
  }

  private async run(
    ownerUserId: string,
    from: string[],
    toSessionId: string,
  ): Promise<void> {
    for (let attempt = 0; !this.closed; attempt += 1) {
      try {
        const moved = await moveShareLinks(
          this.db,
          ownerUserId,
          from,
          toSessionId,
        );
        if (moved.length > 0) {
          this.onMoved(moved, toSessionId);
        }
        return;
      } catch (error) {
        const wait = this.retryMs[attempt];
        if (wait === undefined) {
          this.log.error(
            { err: error, sessionId: toSessionId },
            "share links not moved",
          );
          return;
        }
        this.log.warn(
          { err: error, sessionId: toSessionId },
          "moving share links failed, trying again",
        );
        await new Promise<void>((resolve) => {
          setTimeout(resolve, wait).unref();
        });
      }
    }
  }
}
