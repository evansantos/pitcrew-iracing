import { performance } from "node:perf_hooks";
import {
  acceptedProtocolVersions,
  CURRENT_PROTOCOL_VERSION,
  type ProtocolErrorMessage,
  parseWireMessage,
  type RejectedVersionDecision,
  type RelayRawFrameMessage,
  type SessionInfoMessage,
} from "@pitcrew/protocol";
import type { FastifyBaseLogger } from "fastify";
import type { WebSocket } from "ws";

/**
 * Upstream send rate from ADR 0001. Provisional until EVA-7 measures the real
 * rate, so the limits below are derived from it rather than hardcoded.
 */
export const ADR_UPSTREAM_SEND_HZ = 20;

export interface IngestLimits {
  /** Largest text message a relay may send. Larger ones close the socket (1009). */
  maxMessageBytes: number;
  /** Sustained messages per second per relay token. */
  messagesPerSecond: number;
  /** Short bursts above the sustained rate, in messages. */
  burst: number;
  /**
   * Extra `session.info` messages per second, used only once the budget above
   * is empty. Losing one records the next session under the previous one.
   */
  sessionInfoPerSecond: number;
  sessionInfoBurst: number;
  /** Distinct streamIds one connection may use. */
  maxStreamsPerConnection: number;
}

/** Twice the ADR send rate, so a relay at the ADR rate never hits the limit. */
export const DEFAULT_INGEST_LIMITS: IngestLimits = {
  maxMessageBytes: 64 * 1024,
  messagesPerSecond: ADR_UPSTREAM_SEND_HZ * 2,
  burst: ADR_UPSTREAM_SEND_HZ * 2,
  sessionInfoPerSecond: 1,
  sessionInfoBurst: 5,
  maxStreamsPerConnection: 4,
};

/** A connection is told about each reject reason at most this often. */
export const REJECT_NOTICE_MS = 5_000;

/** How long a new relay connection may wait to be confirmed. */
export const ADMISSION_TIMEOUT_MS = 5_000;

/**
 * What may wait for that: ten full bursts, so a relay that sends a backlog at
 * once is not turned away each time it tries.
 */
const ADMISSION_MAX_BURSTS = 10;
export const ADMISSION_MAX_BYTES = 8 * 1024 * 1024;

/** `error.detail` allows 500 characters. */
const MAX_DETAIL_LENGTH = 500;

/** `WebSocket.OPEN`. The `ws` import is types only. */
const OPEN = 1;

/** Message types a relay may send. Everything else is server to client. */
export type RelayMessage = RelayRawFrameMessage | SessionInfoMessage;

/**
 * One accepted relay message. Owner, device and session come from the relay
 * token and the session it connected to, never from the message.
 */
export interface IngestedMessage {
  ownerUserId: string;
  deviceId: string;
  sessionId: string;
  message: RelayMessage;
  /** `performance.now()` when the message arrived. */
  receivedAt: number;
}

export type IngestListener = (ingested: IngestedMessage) => void;

/** A relay socket was bound to its session. */
export type IngestAttachListener = (connection: IngestConnection) => void;

/** A relay socket closed. The connection is the one that just went away. */
export type IngestCloseListener = (connection: IngestConnection) => void;

export type IngestRejectReason =
  | "binary"
  | "rate_limited"
  | "invalid_json"
  | "invalid_message"
  | "unsupported_version"
  | "unsupported_type"
  | "session_mismatch"
  | "out_of_order"
  | "too_many_streams"
  | "oversized";

export interface IngestMetrics {
  openConnections: number;
  accepted: number;
  rejected: Record<IngestRejectReason, number>;
  replacedConnections: number;
  revokedConnections: number;
}

/** WebSocket close codes the gateway uses. 4000-4999 are application codes. */
export const INGEST_CLOSE = {
  policyViolation: 1008,
  tooLarge: 1009,
  goingAway: 1001,
  replaced: 4000,
  revoked: 4001,
  sessionDeleted: 4002,
  /** It could not be confirmed that the relay may still publish. */
  tryAgainLater: 1013,
} as const;

export interface IngestConnection {
  ownerUserId: string;
  deviceId: string;
  sessionId: string;
}

interface Bucket {
  tokens: number;
  updatedAt: number;
}

interface LiveConnection extends IngestConnection {
  socket: WebSocket;
  lastSeq: Map<string, number>;
  serverSeq: number;
  /** When the relay was last told about each reject reason. */
  notifiedAt: Map<IngestRejectReason, number>;
  /** The server closed it. Messages still arriving are ignored. */
  closed: boolean;
  /**
   * Messages that came before the relay was confirmed. Null once it is. They
   * count for nothing until then.
   */
  waiting: Array<{
    data: Buffer | ArrayBuffer | Buffer[];
    isBinary: boolean;
  }> | null;
  waitingBytes: number;
}

const REJECT_REASONS: readonly IngestRejectReason[] = [
  "binary",
  "rate_limited",
  "invalid_json",
  "invalid_message",
  "unsupported_version",
  "unsupported_type",
  "session_mismatch",
  "out_of_order",
  "too_many_streams",
  "oversized",
];

/**
 * Accepts relay sockets, checks every message against the protocol before
 * anything else sees it, and routes accepted messages to per-session
 * listeners. One live connection per relay token: the newest wins.
 *
 * State is in memory, so it covers one server process. Fan-out to web
 * viewers is LiveHub (EVA-22); across instances it waits on EVA-7's hosting.
 */
export class IngestGateway {
  readonly limits: IngestLimits;
  private readonly now: () => number;
  private readonly byDevice = new Map<string, LiveConnection>();
  private readonly buckets = new Map<string, Bucket>();
  private readonly infoBuckets = new Map<string, Bucket>();
  private readonly listeners = new Map<string, Set<IngestListener>>();
  private readonly allListeners = new Set<IngestListener>();
  private readonly attachListeners = new Set<IngestAttachListener>();
  private readonly closeListeners = new Set<IngestCloseListener>();
  private readonly counts: Omit<IngestMetrics, "openConnections"> = {
    accepted: 0,
    rejected: Object.fromEntries(
      REJECT_REASONS.map((reason) => [reason, 0]),
    ) as Record<IngestRejectReason, number>,
    replacedConnections: 0,
    revokedConnections: 0,
  };

  constructor(
    limits: IngestLimits = DEFAULT_INGEST_LIMITS,
    now: () => number = () => performance.now(),
  ) {
    this.limits = limits;
    this.now = now;
  }

  /** Listens to one session's accepted messages. Returns the unsubscribe. */
  subscribe(sessionId: string, listener: IngestListener): () => void {
    let set = this.listeners.get(sessionId);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(sessionId, set);
    }
    set.add(listener);
    return () => {
      const current = this.listeners.get(sessionId);
      current?.delete(listener);
      if (current?.size === 0) {
        this.listeners.delete(sessionId);
      }
    };
  }

  /** Listens to every session's accepted messages. Returns the unsubscribe. */
  onAccepted(listener: IngestListener): () => void {
    this.allListeners.add(listener);
    return () => {
      this.allListeners.delete(listener);
    };
  }

  /** Fires for every new relay connection, before its first message. */
  onAttached(listener: IngestAttachListener): () => void {
    this.attachListeners.add(listener);
    return () => {
      this.attachListeners.delete(listener);
    };
  }

  /**
   * Fires when a relay socket closes and nothing newer is still using that
   * owner and session. A replaced socket for the same session does not fire.
   */
  onClosed(listener: IngestCloseListener): () => void {
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  metrics(): IngestMetrics {
    return {
      openConnections: this.byDevice.size,
      accepted: this.counts.accepted,
      rejected: { ...this.counts.rejected },
      replacedConnections: this.counts.replacedConnections,
      revokedConnections: this.counts.revokedConnections,
    };
  }

  /** The live connection for a relay device, if any. */
  connectionFor(deviceId: string): IngestConnection | null {
    const live = this.byDevice.get(deviceId);
    if (live === undefined) {
      return null;
    }
    const { ownerUserId, sessionId } = live;
    return { ownerUserId, deviceId, sessionId };
  }

  /** Whether any live relay connection streams this session now. */
  hasSession(sessionId: string): boolean {
    for (const live of this.byDevice.values()) {
      if (live.sessionId === sessionId) {
        return true;
      }
    }
    return false;
  }

  /**
   * Binds a freshly upgraded socket to its relay device and session. A newer
   * connection for the same device closes the older one.
   */
  /**
   * Binds a relay socket to its session. With `confirm`, none of its messages
   * is used until that says yes. The socket is registered at once, so a
   * revoke or a delete in the meantime finds and closes it.
   */
  attach(
    socket: WebSocket,
    connection: IngestConnection,
    log: FastifyBaseLogger,
    confirm?: () => Promise<boolean>,
  ): void {
    const live: LiveConnection = {
      ...connection,
      socket,
      lastSeq: new Map(),
      serverSeq: 0,
      notifiedAt: new Map(),
      closed: false,
      waiting: confirm === undefined ? null : [],
      waitingBytes: 0,
    };

    const previous = this.byDevice.get(connection.deviceId);
    this.byDevice.set(connection.deviceId, live);
    if (previous !== undefined) {
      this.counts.replacedConnections += 1;
      this.end(previous, INGEST_CLOSE.replaced, "replaced");
    }
    for (const listener of this.attachListeners) {
      try {
        listener(connection);
      } catch (error) {
        log.error({ err: error }, "ingest attach listener failed");
      }
    }

    log.info(
      { deviceId: connection.deviceId, sessionId: connection.sessionId },
      "relay connected",
    );

    socket.on("message", (data, isBinary) => {
      if (live.waiting === null) {
        this.receive(live, data, isBinary, log);
      } else if (
        live.waiting.length < this.limits.burst * ADMISSION_MAX_BURSTS &&
        live.waitingBytes + byteLengthOf(data) <= ADMISSION_MAX_BYTES
      ) {
        // The rate limits apply once it is used, in the order it came in, so
        // a session.info keeps its own budget and its place.
        live.waiting.push({ data, isBinary });
        live.waitingBytes += byteLengthOf(data);
      } else if (!live.closed) {
        // Dropping some would hide a session.info that starts another event,
        // and what follows would go into the old one. The relay starts over.
        log.warn({ deviceId: live.deviceId }, "relay not confirmed in time");
        this.dropUnconfirmed(
          live,
          INGEST_CLOSE.tryAgainLater,
          "try_again_later",
        );
      }
    });

    socket.on("error", (error: Error & { code?: string }) => {
      if (error.code === "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH") {
        this.reject("oversized", log, live);
      }
    });

    socket.on("close", (code) => {
      live.closed = true;
      const current = this.byDevice.get(connection.deviceId);
      const wasCurrent = current === live;
      // A stale socket must not evict the newer connection that replaced it.
      if (wasCurrent) {
        this.byDevice.delete(connection.deviceId);
      }
      const replacement = this.byDevice.get(connection.deviceId);
      const continued =
        !wasCurrent &&
        replacement !== undefined &&
        replacement.ownerUserId === connection.ownerUserId &&
        replacement.sessionId === connection.sessionId;
      if (!continued) {
        this.notifyClosed(connection, log);
      }
      log.info(
        {
          deviceId: connection.deviceId,
          sessionId: connection.sessionId,
          code,
        },
        "relay disconnected",
      );
    });

    if (confirm !== undefined) {
      void this.admit(live, confirm, log);
    }
  }

  /** Uses what a relay sent so far once it is confirmed, or closes it. */
  private async admit(
    live: LiveConnection,
    confirm: () => Promise<boolean>,
    log: FastifyBaseLogger,
  ): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let allowed: boolean;
    try {
      allowed = await Promise.race([
        confirm(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new Error("relay confirmation timed out"));
          }, ADMISSION_TIMEOUT_MS);
        }),
      ]);
    } catch (error) {
      if (!live.closed) {
        log.warn(
          { err: error, deviceId: live.deviceId },
          "relay not confirmed",
        );
        this.dropUnconfirmed(
          live,
          INGEST_CLOSE.tryAgainLater,
          "try_again_later",
        );
      }
      return;
    } finally {
      clearTimeout(timer);
    }
    if (live.closed) {
      return;
    }
    if (!allowed) {
      this.counts.revokedConnections += 1;
      this.dropUnconfirmed(live, INGEST_CLOSE.revoked, "revoked");
      return;
    }
    const waiting = live.waiting ?? [];
    live.waiting = null;
    for (const { data, isBinary } of waiting) {
      // A message can close the connection, and then the rest is ignored.
      this.receive(live, data, isBinary, log);
    }
  }

  private dropUnconfirmed(
    live: LiveConnection,
    code: number,
    reason: string,
  ): void {
    // Not a newer connection of the same device.
    if (this.byDevice.get(live.deviceId) === live) {
      this.byDevice.delete(live.deviceId);
    }
    live.waiting = [];
    this.end(live, code, reason);
  }

  /**
   * Closes the device's live connection, for example after its owner revokes
   * it. Its rate budget is dropped too. Returns whether one was open.
   */
  disconnectDevice(deviceId: string): boolean {
    this.buckets.delete(deviceId);
    this.infoBuckets.delete(deviceId);
    const live = this.byDevice.get(deviceId);
    if (live === undefined) {
      return false;
    }
    this.byDevice.delete(deviceId);
    this.counts.revokedConnections += 1;
    this.end(live, INGEST_CLOSE.revoked, "revoked");
    return true;
  }

  /** Closes the relays streaming one of the owner's sessions, once it is deleted. */
  disconnectSession(ownerUserId: string, sessionId: string): void {
    for (const [deviceId, live] of this.byDevice) {
      if (live.ownerUserId === ownerUserId && live.sessionId === sessionId) {
        this.byDevice.delete(deviceId);
        this.end(live, INGEST_CLOSE.sessionDeleted, "session_deleted");
      }
    }
  }

  /** Closes a relay socket and ignores what it still sends. */
  private end(live: LiveConnection, code: number, reason: string): void {
    live.closed = true;
    live.socket.close(code, reason);
  }

  private notifyClosed(
    connection: IngestConnection,
    log: FastifyBaseLogger,
  ): void {
    for (const listener of this.closeListeners) {
      try {
        listener(connection);
      } catch (error) {
        // A listener must not keep the socket from finishing its close.
        log.error({ err: error }, "ingest close listener failed");
      }
    }
  }

  /** Closes every relay socket, for shutdown. */
  closeAll(): void {
    for (const live of this.byDevice.values()) {
      live.socket.close(INGEST_CLOSE.goingAway, "server shutting down");
    }
    this.byDevice.clear();
  }

  private receive(
    live: LiveConnection,
    data: Buffer | ArrayBuffer | Buffer[],
    isBinary: boolean,
    log: FastifyBaseLogger,
  ): void {
    if (live.closed) {
      return;
    }
    const receivedAt = this.now();

    // The budget is checked before parsing, so a flood costs no JSON work.
    // Over it, only what looks like session info may use the small extra one.
    const { limits } = this;
    const overBudget = !take(
      this.buckets,
      live.deviceId,
      limits.messagesPerSecond,
      limits.burst,
      receivedAt,
    );
    if (
      overBudget &&
      (isBinary ||
        !textOf(data).includes('"session.info"') ||
        !take(
          this.infoBuckets,
          live.deviceId,
          limits.sessionInfoPerSecond,
          limits.sessionInfoBurst,
          receivedAt,
        ))
    ) {
      this.reject("rate_limited", log, live);
      return;
    }

    if (isBinary) {
      this.reject("binary", log, live);
      return;
    }

    let input: unknown;
    try {
      input = JSON.parse(textOf(data));
    } catch {
      this.reject("invalid_json", log, live);
      return;
    }

    const parsed = parseWireMessage(input);
    if (!parsed.ok) {
      if (parsed.code === "invalid_message") {
        this.reject("invalid_message", log, live, parsed.paths);
        return;
      }
      // The relay is too old or too new to talk to this server at all.
      this.reject("unsupported_version", log, live);
      this.sendVersionError(live, parsed);
      this.end(live, INGEST_CLOSE.policyViolation, parsed.code);
      return;
    }

    const message = parsed.message;
    if (overBudget && message.type !== "session.info") {
      this.reject("rate_limited", log, live);
      return;
    }
    if (message.type !== "relay.raw_frame" && message.type !== "session.info") {
      this.reject("unsupported_type", log, live);
      return;
    }

    if (message.sessionId !== live.sessionId) {
      // The token decides the session. A frame naming another one is refused
      // and the connection ends, since the relay is misbehaving.
      this.reject("session_mismatch", log, live);
      this.end(live, INGEST_CLOSE.policyViolation, "session_mismatch");
      return;
    }

    const lastSeq = live.lastSeq.get(message.streamId);
    if (
      lastSeq === undefined &&
      live.lastSeq.size >= this.limits.maxStreamsPerConnection
    ) {
      this.reject("too_many_streams", log, live);
      return;
    }
    if (lastSeq !== undefined && message.seq <= lastSeq) {
      this.reject("out_of_order", log, live);
      return;
    }
    live.lastSeq.set(message.streamId, message.seq);

    this.counts.accepted += 1;
    const listeners = [
      ...this.allListeners,
      ...(this.listeners.get(live.sessionId) ?? []),
    ];
    if (listeners.length === 0) {
      return;
    }
    const ingested: IngestedMessage = {
      ownerUserId: live.ownerUserId,
      deviceId: live.deviceId,
      sessionId: live.sessionId,
      message,
      receivedAt,
    };
    for (const listener of listeners) {
      try {
        listener(ingested);
      } catch (error) {
        log.error(
          { err: error, sessionId: live.sessionId },
          "ingest listener failed",
        );
      }
    }
  }

  /**
   * Counts a refused message, logs it, and tells the relay, which otherwise
   * could not know that a whole race is being dropped. `paths` names the
   * fields that failed. Values are never logged or sent back.
   */
  private reject(
    reason: IngestRejectReason,
    log: FastifyBaseLogger,
    live: LiveConnection,
    paths?: readonly string[],
  ): void {
    this.counts.rejected[reason] += 1;
    const notifiedAt = live.notifiedAt.get(reason);
    const now = this.now();
    // The first of each reason is worth a warning; a stream of them is not.
    const level = notifiedAt === undefined ? "warn" : "debug";
    log[level](
      { reason, paths, deviceId: live.deviceId, sessionId: live.sessionId },
      "relay message rejected",
    );
    if (notifiedAt !== undefined && now - notifiedAt < REJECT_NOTICE_MS) {
      return;
    }
    live.notifiedAt.set(reason, now);
    // An old or new version gets its own error, just before the close.
    if (reason === "unsupported_version") {
      return;
    }
    const detail = (paths ?? []).join(", ").slice(0, MAX_DETAIL_LENGTH);
    this.sendError(live, {
      code: "message_rejected",
      reason,
      ...(detail === "" ? {} : { detail }),
      message: `The server refused a message: ${reason}.`,
      rejectedVersion: null,
      currentVersion: CURRENT_PROTOCOL_VERSION,
      acceptedVersions: acceptedProtocolVersions(),
    });
  }

  private sendVersionError(
    live: LiveConnection,
    decision: RejectedVersionDecision,
  ): void {
    this.sendError(live, {
      code: decision.code,
      message: decision.message,
      rejectedVersion: decision.rejectedVersion,
      currentVersion: decision.currentVersion,
      acceptedVersions: [...decision.acceptedVersions],
    });
  }

  private sendError(
    live: LiveConnection,
    payload: ProtocolErrorMessage["payload"],
  ): void {
    if (live.socket.readyState !== OPEN) {
      return;
    }
    const error: ProtocolErrorMessage = {
      version: CURRENT_PROTOCOL_VERSION,
      type: "error",
      streamId: "server",
      sessionId: live.sessionId,
      seq: live.serverSeq,
      sentAt: new Date().toISOString(),
      payload,
    };
    live.serverSeq += 1;
    live.socket.send(JSON.stringify(error));
  }
}

/** Takes one message from a device's token bucket. False when it is empty. */
function take(
  buckets: Map<string, Bucket>,
  deviceId: string,
  perSecond: number,
  burst: number,
  now: number,
): boolean {
  const bucket = buckets.get(deviceId) ?? { tokens: burst, updatedAt: now };
  const refill = ((now - bucket.updatedAt) / 1000) * perSecond;
  bucket.tokens = Math.min(burst, bucket.tokens + refill);
  bucket.updatedAt = now;
  buckets.set(deviceId, bucket);
  if (bucket.tokens < 1) {
    return false;
  }
  bucket.tokens -= 1;
  return true;
}

function byteLengthOf(data: Buffer | ArrayBuffer | Buffer[]): number {
  return Array.isArray(data)
    ? data.reduce((bytes, part) => bytes + part.byteLength, 0)
    : data.byteLength;
}

function textOf(data: Buffer | ArrayBuffer | Buffer[]): string {
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString("utf8");
  }
  if (data instanceof ArrayBuffer) {
    return Buffer.from(data).toString("utf8");
  }
  return data.toString("utf8");
}
