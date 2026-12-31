import { APP_LOCALES, UNIT_SYSTEMS } from "@pitcrew/core";
import { MAX_NEIGHBOUR_FRAMES } from "@pitcrew/protocol";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { type AuthVerifier, bearerToken, InvalidTokenError } from "./auth.js";
import type { AppDatabase } from "./db/client.js";
import {
  countActiveShareLinksForOwner,
  createPairingCode,
  createShareLink,
  deleteSessionForOwner,
  endOwnedSession,
  findOrCreateUserBySubject,
  getSessionForOwner,
  listLapsForOwner,
  listRelayDevicesForOwner,
  listSessionsForOwner,
  listShareLinksForOwner,
  revokeRelayDeviceForOwner,
  revokeShareLinkForOwner,
  updateUserPreferences,
} from "./db/records.js";
import type {
  laps,
  relayDevices,
  sessions,
  shareLinks,
  users,
} from "./db/schema.js";
import type { LiveGrant } from "./live.js";
import type { ObjectStore } from "./object-store.js";
import { InvalidFrameCursorError, pageFrames } from "./recording.js";
import { SHARE_LIMITS } from "./share-limits.js";

export interface ApiRateLimit {
  /** Requests per window per client IP. */
  max: number;
  timeWindow: number;
}

/** Applies to every /api route, so failed sign-ins are limited too. */
export const DEFAULT_API_RATE_LIMIT: ApiRateLimit = {
  max: 120,
  timeWindow: 60_000,
};

export interface ApiDependencies {
  db: AppDatabase;
  verifier: AuthVerifier;
  rateLimit: ApiRateLimit;
  /** Called after a device is revoked, so its live socket can be closed. */
  onRelayDeviceRevoked?: (deviceId: string) => void;
  /**
   * Whether a live relay depends on this session although it records into
   * another one. Deleting it then answers 409.
   */
  isSessionInUse?: (sessionId: string) => boolean;
  /**
   * Stops the relays recording into a session that is about to be deleted and
   * drops what is not written yet, so nothing is written after its objects go.
   */
  stopRecording?: (ownerUserId: string, sessionId: string) => Promise<void>;
  /**
   * The session a relay session records into now. A page opened in practice
   * keeps that session's id after the race moves to its own row.
   */
  recordingSessionFor?: (sessionId: string) => string;
  /** Called after a session is deleted, so its live viewers can be closed. */
  onSessionDeleted?: (sessionId: string) => void;
  /** Issues a ticket for the live socket. Without it, live tickets answer 404. */
  issueLiveTicket?: (grant: LiveGrant) => { ticket: string; expiresAt: Date };
  /** Spectators watching through a share link right now. Zero when not given. */
  shareLinkViewerCount?: (shareLinkId: string) => number;
  /** Called after a share link is revoked, so its spectators can be closed. */
  onShareLinkRevoked?: (shareLinkId: string) => void;
  /** Owner-prefixed recordings. Without it, frame reads answer 404. */
  objectStore?: ObjectStore;
}

/** The caller's internal user row. Its `clerkSubject` never leaves the server. */
export type AuthenticatedUser = typeof users.$inferSelect;

declare module "fastify" {
  interface FastifyRequest {
    user: AuthenticatedUser | null;
  }
}

const sessionParams = z.strictObject({ id: z.uuid() });
const deviceParams = z.strictObject({ id: z.uuid() });
const shareLinkParams = z.strictObject({ id: z.uuid() });
const emptyObject = z.strictObject({});

const preferencesBody = z
  .strictObject({
    locale: z.enum(APP_LOCALES).optional(),
    units: z.enum(UNIT_SYSTEMS).optional(),
  })
  .refine((body) => body.locale !== undefined || body.units !== undefined, {
    message: "set locale, units, or both",
  });

const meResponse = z.object({
  id: z.uuid(),
  locale: z.enum(APP_LOCALES).nullable(),
  units: z.enum(UNIT_SYSTEMS).nullable(),
  createdAt: z.string(),
});

const sessionResponse = z.object({
  id: z.uuid(),
  relayDeviceId: z.uuid().nullable(),
  trackName: z.string(),
  carName: z.string(),
  sessionType: z.string(),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
  hasRecording: z.boolean(),
  createdAt: z.string(),
});

const lapResponse = z.object({
  id: z.uuid(),
  lapNumber: z.number().int(),
  lapTimeSeconds: z.number(),
  fuelUsedLiters: z.number().nullable(),
  isValid: z.boolean(),
});

const liveTicketResponse = z.object({
  ticket: z.string(),
  expiresAt: z.string(),
});

const createShareLinkBody = z.strictObject({
  expiresInMinutes: z
    .number()
    .int()
    .min(SHARE_LIMITS.minExpiresInMinutes)
    .max(SHARE_LIMITS.maxExpiresInMinutes)
    .optional(),
  maxViewers: z.number().int().min(1).max(SHARE_LIMITS.maxViewers).optional(),
});

const shareLinkResponse = z.object({
  id: z.uuid(),
  sessionId: z.uuid(),
  expiresAt: z.string(),
  maxViewers: z.number().int(),
  createdAt: z.string(),
  revokedAt: z.string().nullable(),
});

const pairingCodeResponse = z.object({
  code: z.string(),
  expiresAt: z.string(),
});

export const relayDeviceResponse = z.object({
  id: z.uuid(),
  label: z.string(),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
});

/**
 * Signed-in routes under /api. Every route here requires a valid Clerk
 * session token, and every record is looked up by the caller's internal user
 * ID. A record the caller does not own answers 404, the same as one that does
 * not exist, so IDs cannot be probed.
 */
export async function registerApi(
  app: FastifyInstance,
  deps: ApiDependencies,
): Promise<void> {
  app.decorateRequest("user", null);

  await app.register(
    async (scope) => {
      const api = scope.withTypeProvider<ZodTypeProvider>();
      const config = {
        rateLimit: {
          max: deps.rateLimit.max,
          timeWindow: deps.rateLimit.timeWindow,
        },
      };

      // preValidation runs after the rate limiter's onRequest hook and before
      // schema validation, so an anonymous caller learns nothing about inputs.
      api.addHook("preValidation", async (request, reply) => {
        const token = bearerToken(request.headers.authorization);
        if (token === null) {
          reply.header("www-authenticate", "Bearer");
          throw httpError(401);
        }
        let subject: string;
        try {
          ({ subject } = await deps.verifier.verify(token));
        } catch (error) {
          if (error instanceof InvalidTokenError) {
            request.log.info({ reason: error.message }, "token refused");
            reply.header("www-authenticate", 'Bearer error="invalid_token"');
            throw httpError(401);
          }
          request.log.error({ err: error }, "token verification unavailable");
          throw httpError(503);
        }
        request.user = await findOrCreateUserBySubject(deps.db, subject);
      });

      api.get(
        "/me",
        {
          config,
          schema: {
            params: emptyObject,
            querystring: emptyObject,
            response: { 200: meResponse },
          },
        },
        async (request) => toMe(requireUser(request)),
      );

      api.patch(
        "/me/preferences",
        {
          config,
          schema: {
            params: emptyObject,
            querystring: emptyObject,
            body: preferencesBody,
            response: { 200: meResponse },
          },
        },
        async (request) => {
          const user = await updateUserPreferences(
            deps.db,
            requireUser(request).id,
            request.body,
          );
          return toMe(user);
        },
      );

      api.get(
        "/sessions",
        {
          config,
          schema: {
            params: emptyObject,
            querystring: emptyObject,
            response: { 200: z.object({ sessions: z.array(sessionResponse) }) },
          },
        },
        async (request) => {
          const rows = await listSessionsForOwner(
            deps.db,
            requireUser(request).id,
          );
          return { sessions: rows.map(toSession) };
        },
      );

      api.get(
        "/sessions/:id",
        {
          config,
          schema: {
            params: sessionParams,
            querystring: emptyObject,
            response: { 200: sessionResponse },
          },
        },
        async (request) => {
          const session = await getSessionForOwner(
            deps.db,
            requireUser(request).id,
            request.params.id,
          );
          if (session === null) {
            throw httpError(404);
          }
          return toSession(session);
        },
      );

      api.get(
        "/sessions/:id/laps",
        {
          config,
          schema: {
            params: sessionParams,
            querystring: emptyObject,
            response: { 200: z.object({ laps: z.array(lapResponse) }) },
          },
        },
        async (request) => {
          const ownerUserId = requireUser(request).id;
          const session = await getSessionForOwner(
            deps.db,
            ownerUserId,
            request.params.id,
          );
          if (session === null) {
            throw httpError(404);
          }
          const rows = await listLapsForOwner(deps.db, ownerUserId, session.id);
          return { laps: rows.map(toLap) };
        },
      );

      api.get(
        "/sessions/:id/frames",
        {
          config,
          schema: {
            params: sessionParams,
            querystring: z.object({
              fromLap: z.coerce.number().int().nonnegative().optional(),
              toLap: z.coerce.number().int().nonnegative().optional(),
              neighbourFrames: z.coerce
                .number()
                .int()
                .min(0)
                .max(MAX_NEIGHBOUR_FRAMES)
                .optional(),
              every: z.coerce.number().int().min(1).max(1000).default(1),
              limit: z.coerce.number().int().min(1).max(5000).default(500),
              cursor: z.string().min(1).optional(),
            }),
          },
        },
        async (request, reply) => {
          const ownerUserId = requireUser(request).id;
          const session = await getSessionForOwner(
            deps.db,
            ownerUserId,
            request.params.id,
          );
          if (
            session?.recordingObjectKey == null ||
            deps.objectStore === undefined
          ) {
            throw httpError(404);
          }
          if (!session.recordingObjectKey.startsWith(`${ownerUserId}/`)) {
            throw httpError(404);
          }
          try {
            return await pageFrames(
              deps.objectStore,
              session.recordingObjectKey,
              {
                fromLap: request.query.fromLap,
                toLap: request.query.toLap,
                neighbourFrames: request.query.neighbourFrames,
                every: request.query.every,
                limit: request.query.limit,
                cursor: request.query.cursor ?? null,
              },
              request.log,
            );
          } catch (error) {
            // A cursor this server never issued, or one from another query.
            // Clients only send back the last page's cursor, so this is a
            // client bug, not the end of the recording (EVA-71).
            if (error instanceof InvalidFrameCursorError) {
              request.log.info("invalid frames cursor");
              return reply
                .code(400)
                .send({ error: "invalid_cursor", requestId: request.id });
            }
            throw error;
          }
        },
      );

      api.delete(
        "/sessions/:id",
        {
          config,
          schema: {
            params: sessionParams,
            querystring: emptyObject,
            // No body. Fastify leaves it undefined or null depending on hooks.
            body: z.null().optional(),
          },
        },
        async (request, reply) => {
          const ownerUserId = requireUser(request).id;
          const session = await getSessionForOwner(
            deps.db,
            ownerUserId,
            request.params.id,
          );
          if (session === null) {
            throw httpError(404);
          }
          if (deps.isSessionInUse?.(session.id) === true) {
            throw httpError(409);
          }
          const { objectStore } = deps;
          const prefix = session.recordingObjectKey;
          const removable =
            objectStore !== undefined && prefix?.startsWith(`${ownerUserId}/`)
              ? { objectStore, prefix }
              : null;
          // Fails here, with the relay still recording, when storage is down.
          await removable?.objectStore.list(removable.prefix);
          // Ended first, so a relay that reconnects while the objects go
          // opens a new recording instead of writing to this one.
          await endOwnedSession(deps.db, ownerUserId, session.id, new Date());
          await deps.stopRecording?.(ownerUserId, session.id);
          if (removable !== null) {
            const keys = await removable.objectStore.list(removable.prefix);
            for (const key of keys) {
              if (key.startsWith(`${ownerUserId}/`)) {
                await removable.objectStore.delete(key);
              }
            }
          }
          const deleted = await deleteSessionForOwner(
            deps.db,
            ownerUserId,
            request.params.id,
          );
          if (!deleted) {
            throw httpError(404);
          }
          deps.onSessionDeleted?.(request.params.id);
          return reply.code(204).send();
        },
      );

      api.post(
        "/sessions/:id/live-ticket",
        {
          config,
          schema: {
            params: sessionParams,
            querystring: emptyObject,
            body: z.null().optional(),
            response: { 201: liveTicketResponse },
          },
        },
        async (request, reply) => {
          const userId = requireUser(request).id;
          const session = await getSessionForOwner(
            deps.db,
            userId,
            request.params.id,
          );
          if (session === null || deps.issueLiveTicket === undefined) {
            throw httpError(404);
          }
          const { ticket, expiresAt } = deps.issueLiveTicket({
            userId,
            sessionId: session.id,
          });
          return reply
            .code(201)
            .header("cache-control", "no-store")
            .send({ ticket, expiresAt: expiresAt.toISOString() });
        },
      );

      api.post(
        "/sessions/:id/share-links",
        {
          config,
          schema: {
            params: sessionParams,
            querystring: emptyObject,
            body: createShareLinkBody.nullable().optional(),
            response: {
              201: shareLinkResponse.extend({ code: z.string() }),
            },
          },
        },
        async (request, reply) => {
          const ownerUserId = requireUser(request).id;
          const session = await getSessionForOwner(
            deps.db,
            ownerUserId,
            deps.recordingSessionFor?.(request.params.id) ?? request.params.id,
          );
          if (session === null) {
            throw httpError(404);
          }
          if (
            session.endedAt !== null ||
            (await countActiveShareLinksForOwner(deps.db, ownerUserId)) >=
              SHARE_LIMITS.maxActiveLinksPerOwner
          ) {
            throw httpError(409);
          }
          const minutes =
            request.body?.expiresInMinutes ??
            SHARE_LIMITS.defaultExpiresInMinutes;
          const link = await createShareLink(deps.db, {
            ownerUserId,
            sessionId: session.id,
            expiresAt: new Date(Date.now() + minutes * 60_000),
            maxViewers:
              request.body?.maxViewers ?? SHARE_LIMITS.defaultMaxViewers,
          });
          request.log.info({ shareLinkId: link.id }, "share link created");
          // The code is shown this once. Only its hash is stored.
          return reply
            .code(201)
            .header("cache-control", "no-store")
            .send({ ...toShareLink(link), code: link.code });
        },
      );

      api.get(
        "/sessions/:id/share-links",
        {
          config,
          schema: {
            params: sessionParams,
            querystring: emptyObject,
            response: {
              200: z.object({
                links: z.array(
                  shareLinkResponse.extend({ viewers: z.number().int() }),
                ),
              }),
            },
          },
        },
        async (request) => {
          const ownerUserId = requireUser(request).id;
          const session = await getSessionForOwner(
            deps.db,
            ownerUserId,
            deps.recordingSessionFor?.(request.params.id) ?? request.params.id,
          );
          if (session === null) {
            throw httpError(404);
          }
          const rows = await listShareLinksForOwner(
            deps.db,
            ownerUserId,
            session.id,
          );
          return {
            links: rows.map((link) => ({
              ...toShareLink(link),
              viewers: deps.shareLinkViewerCount?.(link.id) ?? 0,
            })),
          };
        },
      );

      api.delete(
        "/share-links/:id",
        {
          config,
          schema: {
            params: shareLinkParams,
            querystring: emptyObject,
            body: z.null().optional(),
          },
        },
        async (request, reply) => {
          const revoked = await revokeShareLinkForOwner(
            deps.db,
            requireUser(request).id,
            request.params.id,
          );
          if (revoked === null) {
            throw httpError(404);
          }
          deps.onShareLinkRevoked?.(request.params.id);
          return reply.code(204).send();
        },
      );

      api.post(
        "/relay/pairing-codes",
        {
          config,
          schema: {
            params: emptyObject,
            querystring: emptyObject,
            body: z.null().optional(),
            response: { 201: pairingCodeResponse },
          },
        },
        async (request, reply) => {
          const { code, expiresAt } = await createPairingCode(
            deps.db,
            requireUser(request).id,
          );
          return reply
            .code(201)
            .header("cache-control", "no-store")
            .send({ code, expiresAt: expiresAt.toISOString() });
        },
      );

      api.get(
        "/relay/devices",
        {
          config,
          schema: {
            params: emptyObject,
            querystring: emptyObject,
            response: {
              200: z.object({ devices: z.array(relayDeviceResponse) }),
            },
          },
        },
        async (request) => {
          const rows = await listRelayDevicesForOwner(
            deps.db,
            requireUser(request).id,
          );
          return { devices: rows.map(toRelayDevice) };
        },
      );

      api.delete(
        "/relay/devices/:id",
        {
          config,
          schema: {
            params: deviceParams,
            querystring: emptyObject,
            body: z.null().optional(),
          },
        },
        async (request, reply) => {
          const revoked = await revokeRelayDeviceForOwner(
            deps.db,
            requireUser(request).id,
            request.params.id,
          );
          if (!revoked) {
            throw httpError(404);
          }
          deps.onRelayDeviceRevoked?.(request.params.id);
          return reply.code(204).send();
        },
      );
    },
    { prefix: "/api" },
  );
}

function requireUser(request: FastifyRequest): AuthenticatedUser {
  if (request.user === null) {
    throw httpError(401);
  }
  return request.user;
}

export function httpError(statusCode: number): Error & { statusCode: number } {
  return Object.assign(new Error(`http ${statusCode}`), { statusCode });
}

function toMe(user: typeof users.$inferSelect) {
  return {
    id: user.id,
    locale: user.locale,
    units: user.units,
    createdAt: user.createdAt.toISOString(),
  };
}

function toSession(session: typeof sessions.$inferSelect) {
  return {
    id: session.id,
    relayDeviceId: session.relayDeviceId,
    trackName: session.trackName,
    carName: session.carName,
    sessionType: session.sessionType,
    startedAt: session.startedAt.toISOString(),
    endedAt: session.endedAt?.toISOString() ?? null,
    hasRecording: session.recordingObjectKey !== null,
    createdAt: session.createdAt.toISOString(),
  };
}

function toLap(lap: typeof laps.$inferSelect) {
  return {
    id: lap.id,
    lapNumber: lap.lapNumber,
    lapTimeSeconds: lap.lapTimeSeconds,
    fuelUsedLiters: lap.fuelUsedLiters,
    isValid: lap.isValid,
  };
}

/** Never includes the code's hash. */
function toShareLink(link: typeof shareLinks.$inferSelect) {
  return {
    id: link.id,
    sessionId: link.sessionId,
    expiresAt: link.expiresAt.toISOString(),
    maxViewers: link.maxViewers,
    createdAt: link.createdAt.toISOString(),
    revokedAt: link.revokedAt?.toISOString() ?? null,
  };
}

/** Never includes the token hash. */
export function toRelayDevice(device: typeof relayDevices.$inferSelect) {
  return {
    id: device.id,
    label: device.label,
    createdAt: device.createdAt.toISOString(),
    lastUsedAt: device.lastUsedAt?.toISOString() ?? null,
    revokedAt: device.revokedAt?.toISOString() ?? null,
  };
}
