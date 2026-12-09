import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { type ApiRateLimit, httpError } from "./api.js";
import type { AppDatabase } from "./db/client.js";
import { findActiveShareLinkByCode, normalizeShareCode } from "./db/records.js";
import type { LiveGrant } from "./live.js";

export { SHARE_LIMITS } from "./share-limits.js";

/**
 * Joining guesses a 6-character code, so it is limited much harder than the
 * signed-in API: 10 tries a minute per client IP, like relay pairing.
 */
export const DEFAULT_SHARE_JOIN_RATE_LIMIT: ApiRateLimit = {
  max: 10,
  timeWindow: 60_000,
};

export interface ShareDependencies {
  db: AppDatabase;
  joinRateLimit: ApiRateLimit;
  /** Issues a ticket for the live socket. Without it, joining answers 404. */
  issueLiveTicket?: (grant: LiveGrant) => { ticket: string; expiresAt: Date };
}

const emptyObject = z.strictObject({});

// The code travels in the body, never the path, so request logs never hold it.
const joinBody = z.strictObject({ code: z.string().min(1).max(16) });

const joinResponse = z.object({
  ticket: z.string(),
  expiresAt: z.string(),
  shareExpiresAt: z.string(),
});

/**
 * `POST /share/live-ticket` lets anyone with a share code watch that one
 * session live, without an account. It trades the code for a 30-second live
 * ticket. Unknown, mistyped, revoked and expired codes, and codes of sessions
 * that have ended, all answer the same 404.
 */
export async function registerShare(
  app: FastifyInstance,
  deps: ShareDependencies,
): Promise<void> {
  await app.register(async (scope) => {
    const routes = scope.withTypeProvider<ZodTypeProvider>();

    routes.post(
      "/share/live-ticket",
      {
        config: {
          rateLimit: {
            max: deps.joinRateLimit.max,
            timeWindow: deps.joinRateLimit.timeWindow,
          },
        },
        schema: {
          params: emptyObject,
          querystring: emptyObject,
          body: joinBody,
          response: { 201: joinResponse },
        },
      },
      async (request, reply) => {
        const code = normalizeShareCode(request.body.code);
        const link =
          code === null ? null : await findActiveShareLinkByCode(deps.db, code);
        if (link === null || deps.issueLiveTicket === undefined) {
          throw httpError(404);
        }
        const { ticket, expiresAt } = deps.issueLiveTicket({
          userId: link.ownerUserId,
          sessionId: link.sessionId,
          shareLink: {
            id: link.id,
            maxViewers: link.maxViewers,
            expiresAt: link.expiresAt.getTime(),
          },
        });
        request.log.info({ shareLinkId: link.id }, "share joined");
        return reply.code(201).header("cache-control", "no-store").send({
          ticket,
          expiresAt: expiresAt.toISOString(),
          shareExpiresAt: link.expiresAt.toISOString(),
        });
      },
    );
  });
}
