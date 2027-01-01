import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { BlockList, isIP } from "node:net";
import type { Writable } from "node:stream";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import websocket from "@fastify/websocket";
import Fastify, { type FastifyInstance, type FastifyReply } from "fastify";
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from "fastify-type-provider-zod";
import { z } from "zod";
import {
  type ApiRateLimit,
  DEFAULT_API_RATE_LIMIT,
  registerApi,
} from "./api.js";
import {
  type AuthVerifier,
  createClerkVerifier,
  refuseAllVerifier,
} from "./auth.js";
import { ConfigError, type ServerConfig } from "./config.js";
import { type AppDatabase, openDatabase } from "./db/client.js";
import { startHeartbeat } from "./heartbeat.js";
import { IngestGateway, type IngestLimits } from "./ingest.js";
import { LiveHub, LiveTicketStore } from "./live.js";
import { registerLive } from "./live-socket.js";
import {
  MemoryObjectStore,
  type ObjectStore,
  S3ObjectStore,
} from "./object-store.js";
import { applyRetention, SessionRecorder } from "./recording.js";
import { DEFAULT_RELAY_PAIR_RATE_LIMIT, registerRelay } from "./relay.js";
import { DEFAULT_SHARE_JOIN_RATE_LIMIT, registerShare } from "./share.js";
import { ShareLinkMoves } from "./share-moves.js";
import { SnapshotEngine } from "./snapshot.js";
import { StrategyEngine, type StrategyEngineOptions } from "./strategy.js";
import { OutlineEngine } from "./track-outline.js";

const REQUEST_ID = /^[A-Za-z0-9._-]{1,200}$/;

const emptyObject = z.strictObject({});

/** Params and query for GET, HEAD, and TRACE. Fastify rejects a body schema on those methods. */
export const noInputSchema = {
  params: emptyObject,
  querystring: emptyObject,
};

/**
 * How long a peer has to answer a close before its socket is destroyed. `ws`
 * waits 30 s by default, so one phone that dropped off the network would
 * outlast SHUTDOWN_DRAIN_MS and a revoked relay could hold its socket open.
 */
export const CLOSE_TIMEOUT_MS = 1_500;

/** How often the recorder tries again what an outage left behind. */
export const RECORDER_SWEEP_MS = 30_000;

const BODYLESS_METHODS = new Set(["GET", "HEAD", "TRACE"]);

declare module "fastify" {
  interface FastifyInstance {
    markNotReady: () => void;
  }
}

export interface BuildServerOptions {
  logStream?: Writable;
  /** Defaults to a pool on config.databaseUrl, closed with the server. */
  database?: AppDatabase;
  /** Defaults to Clerk from config.auth. */
  verifier?: AuthVerifier;
  apiRateLimit?: ApiRateLimit;
  relayPairRateLimit?: ApiRateLimit;
  shareJoinRateLimit?: ApiRateLimit;
  /** Defaults to a gateway with DEFAULT_INGEST_LIMITS. */
  ingestGateway?: IngestGateway;
  ingestLimits?: IngestLimits;
  /** Defaults to a hub with DEFAULT_LIVE_LIMITS. */
  liveHub?: LiveHub;
  liveTickets?: LiveTicketStore;
  /** Defaults to S3 from config, or memory outside production. */
  objectStore?: ObjectStore;
  /** Reconnect grace and timers for the strategy engine, for tests. */
  strategy?: Pick<StrategyEngineOptions, "releaseGraceMs" | "timers">;
  /** How often sockets are pinged. Defaults to HEARTBEAT_MS. */
  heartbeatMs?: number;
}

export async function buildServer(
  config: ServerConfig,
  options: BuildServerOptions = {},
): Promise<FastifyInstance> {
  const verifier = options.verifier ?? verifierFor(config);
  const app = Fastify({
    exposeHeadRoutes: false,
    return503OnClosing: true,
    forceCloseConnections: "idle",
    genReqId: requestIdFrom,
    trustProxy: trustProxyOption(config.trustProxy),
    logger: {
      level: config.logLevel,
      serializers: {
        req(request: {
          method?: string;
          url?: string;
          host?: string;
          ip?: string;
          socket?: { remotePort?: number };
        }) {
          return {
            method: request.method,
            url: pathWithoutQuery(request.url),
            host: request.host,
            remoteAddress: request.ip,
            remotePort: request.socket?.remotePort,
          };
        },
      },
      ...(options.logStream === undefined ? {} : { stream: options.logStream }),
    },
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  let ready = true;
  app.decorate("markNotReady", () => {
    ready = false;
  });

  app.addHook("onRequest", async (request, reply) => {
    reply.header("x-request-id", request.id);
  });

  app.setErrorHandler((error, request, reply) => {
    const statusCode = clientStatusCode(error);
    if (statusCode >= 500) {
      request.log.error({ err: error }, "request failed");
    } else {
      request.log.info({ err: error }, "request failed");
    }
    sendClientError(reply, statusCode, request.id);
  });

  app.setNotFoundHandler((request, reply) => {
    request.log.info(
      { path: pathWithoutQuery(request.url) },
      "route not found",
    );
    sendClientError(reply, 404, request.id);
  });

  await app.register(cors, {
    credentials: true,
    exposedHeaders: ["x-request-id"],
    // The plugin's default leaves out DELETE and PATCH, so a browser would
    // never send a revoke or a delete.
    methods: ["GET", "HEAD", "POST", "PATCH", "DELETE"],
    origin(origin, callback) {
      if (origin !== undefined && config.corsOrigins.includes(origin)) {
        callback(null, origin);
        return;
      }
      callback(null, false);
    },
  });

  // Application routes declare params and query, plus body when the method accepts one.
  // Fastify rejects a body schema on GET, HEAD, and TRACE. The CORS plugin's OPTIONS *
  // preflight route is registered above and is not an application route.
  app.addHook("onRoute", (route) => {
    const schema = route.schema;
    const methods = (
      Array.isArray(route.method) ? route.method : [route.method]
    ).map((method) => method.toUpperCase());
    const needsBody = methods.some((method) => !BODYLESS_METHODS.has(method));
    const missing: string[] = [];
    if (schema?.params === undefined) missing.push("params");
    if (schema?.querystring === undefined) missing.push("querystring");
    if (needsBody && schema?.body === undefined) missing.push("body");
    if (missing.length > 0) {
      throw new Error(
        `Route ${methods.join(",")} ${route.url} must declare ${missing.join(", ")} schemas`,
      );
    }
  });

  // Limits only routes that opt in with `config.rateLimit`.
  await app.register(rateLimit, { global: false });

  let database = options.database;
  if (database === undefined) {
    // postgres.js connects on first query, so building the server does not.
    const opened = openDatabase(config.databaseUrl, config.databasePoolMax);
    database = opened.db;
    app.addHook("onClose", async () => {
      await opened.close();
    });
  }

  const gateway =
    options.ingestGateway ?? new IngestGateway(options.ingestLimits);
  const objectStore = objectStoreFor(config, options.objectStore);
  const recorder = new SessionRecorder(database, objectStore, app.log);
  gateway.onAccepted((message) => {
    recorder.accept(message);
  });
  gateway.onClosed((connection) => {
    recorder.release(connection.ownerUserId, connection.sessionId);
  });
  const hub = options.liveHub ?? new LiveHub();
  gateway.onClosed(() => {
    hub.relayClosed();
  });
  // A relay may reuse its streamId from seq 0 after a restart.
  gateway.onAttached((connection) => {
    hub.relayAttached(connection.sessionId);
    recorder.attach(connection.ownerUserId, connection.sessionId);
  });
  // Runs inside `recorder.accept`, which is the first to see each message, so
  // a spectator is held before the message that raised the doubt goes out.
  recorder.onUncertain = (relaySessionId, uncertain) => {
    hub.holdSpectators(relaySessionId, uncertain);
  };
  hub.isRelayConnected = (sessionId) => gateway.hasSession(sessionId);
  const liveTickets = options.liveTickets ?? new LiveTicketStore();
  const shareMoves = new ShareLinkMoves(
    database,
    app.log,
    (links, sessionId) => {
      hub.followShareLinks(links, sessionId);
    },
  );
  // The relay streams under one session id while each event records into its
  // own row, so viewers and share links follow the recording.
  recorder.onMapped = ({ ownerUserId, relaySessionId, recordingId, key }) => {
    const previous = hub.follow(relaySessionId, recordingId, key);
    // A code follows one relay session from practice into the race. It stays
    // behind when another relay still records what it was made for, and when
    // the same event starts over: that recording may have been an earlier
    // evening's, reused, and its spectators were not invited to this one.
    if (previous?.key === key) {
      return;
    }
    const left = [relaySessionId, ...(previous ? [previous.recordingId] : [])];
    const from = left.filter((id) => !hub.recordedByOther(id, relaySessionId));
    shareMoves.move(ownerUserId, from, recordingId);
  };
  // A relay that drops and reconnects keeps its tracker for a grace period
  // (EVA-72). A session another relay connection still streams is never
  // released.
  const strategy = new StrategyEngine({
    ...options.strategy,
    isConnected: (sessionId) => gateway.hasSession(sessionId),
  });
  const snapshots = new SnapshotEngine({
    isConnected: (sessionId) => gateway.hasSession(sessionId),
  });
  const outlines = new OutlineEngine({
    db: database,
    log: app.log,
    publish: (message) => {
      hub.publish(message);
    },
    isConnected: (sessionId) => gateway.hasSession(sessionId),
  });
  app.addHook("onClose", async () => {
    shareMoves.close();
    strategy.close();
    snapshots.close();
    outlines.close();
  });
  // Session info goes straight to viewers. Raw frames become domain snapshots
  // (EVA-16), feed the lap tracker and become strategy recommendations
  // (EVA-61).
  gateway.onAccepted(({ ownerUserId, message }) => {
    if (message.type === "session.info") {
      hub.publish(message);
    }
    outlines.accept(ownerUserId, message);
    const sessionNum =
      message.type === "relay.raw_frame" ? message.payload.SessionNum : null;
    const snapshot = snapshots.accept(message);
    if (snapshot !== null) {
      hub.publish(snapshot, sessionNum);
    }
    const recommendation = strategy.accept(message);
    if (recommendation !== null) {
      hub.publish(recommendation, sessionNum);
    }
  });
  gateway.onClosed((connection) => {
    strategy.releaseLater(connection.sessionId);
    snapshots.releaseLater(connection.sessionId);
    outlines.releaseLater(connection.sessionId);
  });
  // Not inline: `closeTimeout` is a `ws` option @types/ws does not know yet.
  const socketOptions = {
    // Counted after decompression too, so a small message cannot unpack into
    // a large one.
    maxPayload: gateway.limits.maxMessageBytes,
    closeTimeout: CLOSE_TIMEOUT_MS,
    // A strategy message with 60 cars is about 32 KB of JSON, 15 times a
    // second, and nearly the same each time. Keeping the server's window
    // between messages (context takeover) sends only what changed. It costs
    // about 200 KB per viewer. Relays do not get to keep one here.
    perMessageDeflate: {
      threshold: 1024,
      zlibDeflateOptions: { memLevel: 7 },
      clientNoContextTakeover: true,
    },
  };
  let stopHeartbeat = () => {};
  await app.register(websocket, {
    options: socketOptions,
    errorHandler(error, socket, request) {
      // Socket errors are the client's doing, such as an oversized message.
      request.log.info({ err: error }, "websocket error");
      socket.terminate();
    },
    preClose(done) {
      stopHeartbeat();
      gateway.closeAll();
      hub.closeAll();
      for (const client of this.websocketServer.clients) {
        client.close(1001, "server shutting down");
      }
      this.websocketServer.close();
      done();
    },
  });

  stopHeartbeat = startHeartbeat(
    app.websocketServer,
    app.log,
    options.heartbeatMs,
  );

  const apiRateLimit = options.apiRateLimit ?? DEFAULT_API_RATE_LIMIT;
  await registerApi(app, {
    db: database,
    verifier,
    rateLimit: apiRateLimit,
    onRelayDeviceRevoked: (deviceId) => {
      gateway.disconnectDevice(deviceId);
    },
    recordingSessionFor: (sessionId) => hub.recordingFor(sessionId),
    // The relay of a race still streams under the practice session's id. That
    // row is what lets it reconnect.
    isSessionInUse: (sessionId) =>
      gateway.hasSession(sessionId) &&
      hub.recordingFor(sessionId) !== sessionId,
    stopRecording: async (ownerUserId, sessionId) => {
      for (const relaySessionId of recorder.relaySessionsFor(
        ownerUserId,
        sessionId,
      )) {
        gateway.disconnectSession(ownerUserId, relaySessionId);
        strategy.release(relaySessionId);
      }
      await recorder.discard(ownerUserId, sessionId);
    },
    onSessionDeleted: (sessionId) => {
      hub.endSession(sessionId);
    },
    issueLiveTicket: (grant) => liveTickets.issue(grant),
    shareLinkViewerCount: (shareLinkId) =>
      hub.shareLinkViewerCount(shareLinkId),
    onShareLinkRevoked: (shareLinkId) => {
      hub.disconnectShareLink(shareLinkId);
    },
    objectStore,
  });
  await registerShare(app, {
    db: database,
    joinRateLimit: options.shareJoinRateLimit ?? DEFAULT_SHARE_JOIN_RATE_LIMIT,
    issueLiveTicket: (grant) => liveTickets.issue(grant),
  });
  await registerRelay(app, {
    db: database,
    rateLimit: apiRateLimit,
    pairRateLimit: options.relayPairRateLimit ?? DEFAULT_RELAY_PAIR_RATE_LIMIT,
    gateway,
  });
  const retention = setInterval(
    () => {
      void applyRetention(
        database,
        objectStore,
        config.recordingRetentionDays,
        new Date(),
        (recordingId) => recorder.isRecording(recordingId),
      ).catch((error: unknown) => {
        app.log.error({ err: error }, "recording retention failed");
      });
    },
    60 * 60 * 1000,
  );
  retention.unref();
  // What an outage left behind, once no new frame would write it.
  const recorderSweep = setInterval(() => {
    void recorder.sweep();
  }, RECORDER_SWEEP_MS);
  recorderSweep.unref();
  app.addHook("onClose", async () => {
    clearInterval(retention);
    clearInterval(recorderSweep);
    await recorder.flushAll();
  });

  await registerLive(app, {
    db: database,
    hub,
    tickets: liveTickets,
    rateLimit: apiRateLimit,
    allowedOrigins: config.corsOrigins,
  });

  app.get("/healthz", { schema: noInputSchema }, async () => {
    return { status: "ok" };
  });

  app.get("/readyz", { schema: noInputSchema }, async (_request, reply) => {
    if (!ready) {
      return reply.code(503).send({ status: "not_ready" });
    }
    return { status: "ready" };
  });

  return app;
}

function objectStoreFor(
  config: ServerConfig,
  override: ObjectStore | undefined,
): ObjectStore {
  if (override !== undefined) {
    return override;
  }
  if (config.objectStorage !== null) {
    return new S3ObjectStore(config.objectStorage);
  }
  if (config.nodeEnv === "production") {
    throw new ConfigError(
      "Invalid server config:\n- OBJECT_STORAGE_BUCKET, OBJECT_STORAGE_ACCESS_KEY_ID, and OBJECT_STORAGE_SECRET_ACCESS_KEY are required in production",
    );
  }
  return new MemoryObjectStore();
}

function verifierFor(config: ServerConfig): AuthVerifier {
  if (config.auth !== null) {
    return createClerkVerifier(config.auth);
  }
  if (config.nodeEnv === "production") {
    throw new ConfigError(
      "Invalid server config:\n- AUTH_ISSUER and AUTH_AUTHORIZED_PARTIES are required in production",
    );
  }
  return refuseAllVerifier;
}

/** Private, loopback, link-local and carrier-grade NAT addresses. */
const PRIVATE_PEERS = new BlockList();
for (const [network, prefix] of [
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
] as const) {
  PRIVATE_PEERS.addSubnet(network, prefix, "ipv4");
}
PRIVATE_PEERS.addAddress("::1", "ipv6");
PRIVATE_PEERS.addSubnet("fc00::", 7, "ipv6");
PRIVATE_PEERS.addSubnet("fe80::", 10, "ipv6");

/**
 * Fastify takes addresses as they are. It ignores a plain hop count, because
 * a client that connects directly could claim enough hops to pick its own
 * address. So a count only applies when the connection itself comes from a
 * private address, as a hosting proxy's does.
 */
function trustProxyOption(
  trusted: ServerConfig["trustProxy"],
): false | string[] | ((address: string, hop: number) => boolean) {
  if (trusted === null) {
    return false;
  }
  if (typeof trusted !== "number") {
    return trusted;
  }
  return (address, hop) =>
    hop < trusted && (hop > 0 || isPrivateAddress(address));
}

function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  return (
    family !== 0 && PRIVATE_PEERS.check(address, family === 4 ? "ipv4" : "ipv6")
  );
}

export function pathWithoutQuery(url: string | undefined): string {
  if (url === undefined) {
    return "";
  }
  const query = url.indexOf("?");
  return query === -1 ? url : url.slice(0, query);
}

function requestIdFrom(req: IncomingMessage): string {
  const header = req.headers["x-request-id"];
  if (typeof header === "string" && REQUEST_ID.test(header)) {
    return header;
  }
  return randomUUID();
}

function clientStatusCode(error: unknown): number {
  const statusCode =
    typeof error === "object" &&
    error !== null &&
    "statusCode" in error &&
    typeof error.statusCode === "number"
      ? error.statusCode
      : 500;
  return statusCode >= 400 && statusCode <= 599 ? statusCode : 500;
}

function sendClientError(
  reply: FastifyReply,
  statusCode: number,
  requestId: string,
): void {
  const error = statusCode >= 500 ? "internal_error" : "request_error";
  reply.status(statusCode).send({ error, requestId });
}
