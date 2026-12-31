import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { type ApiRateLimit, httpError } from "./api.js";
import type { AppDatabase } from "./db/client.js";
import { findActiveShareLinkById, getSessionForOwner } from "./db/records.js";
import {
  LIVE_TICKET,
  type LiveGrant,
  type LiveHub,
  type LiveTicketStore,
} from "./live.js";

export interface LiveDependencies {
  db: AppDatabase;
  hub: LiveHub;
  tickets: LiveTicketStore;
  rateLimit: ApiRateLimit;
  /** Browser origins allowed to open the socket, the same list as CORS. */
  allowedOrigins: readonly string[];
}

declare module "fastify" {
  interface FastifyRequest {
    liveGrant: LiveGrant | null;
  }
}

const emptyObject = z.strictObject({});
const liveQuery = z.strictObject({ ticket: z.string().regex(LIVE_TICKET) });

/**
 * `GET /live?ticket=…` is the web app's socket for one live session (EVA-22).
 * The ticket comes from `POST /api/sessions/:id/live-ticket`, which checks the
 * caller owns the session, or from `POST /share/live-ticket`, which checks a
 * share code (EVA-26). It works once, within 30 seconds, and only for the
 * session it was issued for. Access is checked again on connect, so a session
 * deleted, or a link revoked, in between is refused.
 */
export async function registerLive(
  app: FastifyInstance,
  deps: LiveDependencies,
): Promise<void> {
  app.decorateRequest("liveGrant", null);

  await app.register(async (scope) => {
    const routes = scope.withTypeProvider<ZodTypeProvider>();

    routes.get(
      "/live",
      {
        config: {
          rateLimit: {
            max: deps.rateLimit.max,
            timeWindow: deps.rateLimit.timeWindow,
          },
        },
        websocket: true,
        schema: { params: emptyObject, querystring: liveQuery },
        preHandler: async (request) => {
          // A ticket in the URL already stops other sites from opening the
          // socket with the user's cookies. Checking the origin is a second lock.
          const origin = request.headers.origin;
          if (origin !== undefined && !deps.allowedOrigins.includes(origin)) {
            throw httpError(403);
          }
          const grant = deps.tickets.redeem(request.query.ticket);
          if (grant === null) {
            throw httpError(401);
          }
          if (grant.shareLink === undefined) {
            const session = await getSessionForOwner(
              deps.db,
              grant.userId,
              grant.sessionId,
            );
            if (session === null) {
              throw httpError(404);
            }
            request.liveGrant = grant;
            return;
          }
          // A spectator: the link may have been revoked, or the session
          // ended, since the ticket was issued.
          const link = await findActiveShareLinkById(
            deps.db,
            grant.shareLink.id,
          );
          // The link's session is read again here: it moves with the recording
          // when the event goes from practice to the race.
          if (link === null) {
            throw httpError(404);
          }
          request.liveGrant = {
            userId: link.ownerUserId,
            sessionId: link.sessionId,
            shareLink: {
              id: link.id,
              maxViewers: link.maxViewers,
              expiresAt: link.expiresAt.getTime(),
            },
          };
        },
      },
      (socket, request) => {
        const grant = request.liveGrant;
        if (grant === null) {
          socket.close(1008, "unauthorized");
          return;
        }
        deps.hub.attach(socket, grant, request.log);
      },
    );
  });
}
