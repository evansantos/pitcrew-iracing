import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  type ApiRateLimit,
  httpError,
  relayDeviceResponse,
  toRelayDevice,
} from "./api.js";
import { bearerToken } from "./auth.js";
import type { AppDatabase } from "./db/client.js";
import { authenticateRelayToken, redeemPairingCode } from "./db/records.js";
import type { relayDevices } from "./db/schema.js";

/**
 * Pairing is unauthenticated, so it gets a much stricter limit than /api.
 * 10 tries a minute per IP against 30^8 codes that live 10 minutes.
 */
export const DEFAULT_RELAY_PAIR_RATE_LIMIT: ApiRateLimit = {
  max: 10,
  timeWindow: 60_000,
};

export interface RelayDependencies {
  db: AppDatabase;
  pairRateLimit: ApiRateLimit;
  rateLimit: ApiRateLimit;
}

export type AuthenticatedRelayDevice = typeof relayDevices.$inferSelect;

declare module "fastify" {
  interface FastifyRequest {
    relayDevice: AuthenticatedRelayDevice | null;
  }
}

const emptyObject = z.strictObject({});

const pairBody = z.strictObject({
  code: z.string().min(1).max(32),
  label: z.string().trim().min(1).max(64),
});

/** Relay tokens are `pcr_` and 43 base64url characters. */
const RELAY_TOKEN = /^pcr_[A-Za-z0-9_-]{43}$/;

/**
 * Routes the desktop relay calls. `POST /relay/pair` trades a one-time code
 * from the signed-in web app for a long-lived device token. Everything else
 * here takes that token as a bearer token. The telemetry socket (EVA-14)
 * authenticates the same way.
 */
export async function registerRelay(
  app: FastifyInstance,
  deps: RelayDependencies,
): Promise<void> {
  app.decorateRequest("relayDevice", null);

  await app.register(
    async (scope) => {
      const relay = scope.withTypeProvider<ZodTypeProvider>();

      relay.post(
        "/pair",
        {
          config: {
            rateLimit: {
              max: deps.pairRateLimit.max,
              timeWindow: deps.pairRateLimit.timeWindow,
            },
          },
          schema: {
            params: emptyObject,
            querystring: emptyObject,
            body: pairBody,
            response: {
              201: z.object({ deviceId: z.uuid(), token: z.string() }),
            },
          },
        },
        async (request, reply) => {
          const paired = await redeemPairingCode(deps.db, request.body);
          if (paired === null) {
            // Unknown, used and expired codes look the same.
            throw httpError(400);
          }
          request.log.info({ deviceId: paired.device.id }, "relay paired");
          return reply
            .code(201)
            .header("cache-control", "no-store")
            .send({ deviceId: paired.device.id, token: paired.token });
        },
      );

      await relay.register(async (authenticated) => {
        const routes = authenticated.withTypeProvider<ZodTypeProvider>();
        const config = {
          rateLimit: {
            max: deps.rateLimit.max,
            timeWindow: deps.rateLimit.timeWindow,
          },
        };

        routes.addHook("preValidation", async (request, reply) => {
          request.relayDevice = await relayDeviceFor(deps.db, request);
          if (request.relayDevice === null) {
            reply.header("www-authenticate", 'Bearer realm="relay"');
            throw httpError(401);
          }
        });

        routes.get(
          "/me",
          {
            config,
            schema: {
              params: emptyObject,
              querystring: emptyObject,
              response: { 200: relayDeviceResponse },
            },
          },
          async (request) => {
            if (request.relayDevice === null) {
              throw httpError(401);
            }
            return toRelayDevice(request.relayDevice);
          },
        );
      });
    },
    { prefix: "/relay" },
  );
}

/** The device for the request's relay token, or null when it is missing, malformed or revoked. */
export async function relayDeviceFor(
  db: AppDatabase,
  request: FastifyRequest,
): Promise<AuthenticatedRelayDevice | null> {
  const token = bearerToken(request.headers.authorization);
  if (token === null || !RELAY_TOKEN.test(token)) {
    return null;
  }
  return authenticateRelayToken(db, token);
}
