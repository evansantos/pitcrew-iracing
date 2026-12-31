import { performance } from "node:perf_hooks";
import {
  CURRENT_PROTOCOL_VERSION,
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
  /** Distinct streamIds one connection may use. */
  maxStreamsPerConnection: number;
}

/** Twice the ADR send rate, so a relay at the ADR rate never hits the limit. */
export const DEFAULT_INGEST_LIMITS: IngestLimits = {
  maxMessageBytes: 64 * 1024,
  messagesPerSecond: ADR_UPSTREAM_SEND_HZ * 2,
  burst: ADR_UPSTREAM_SEND_HZ * 2,
  maxStreamsPerConnection: 4,
};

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
  /** The server closed it. Messages still arriving are ignored. */
  closed: boolean;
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
  private readonly listeners = new Map<string, Set<IngestListener>>();
  private readonly allListeners = new Set<IngestListener>();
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
  attach(
    socket: WebSocket,
    connection: IngestConnection,
    log: FastifyBaseLogger,
  ): void {
    const live: LiveConnection = {
      ...connection,
      socket,
      lastSeq: new Map(),
      serverSeq: 0,
      closed: false,
    };

    const previous = this.byDevice.get(connection.deviceId);
    this.byDevice.set(connection.deviceId, live);
    if (previous !== undefined) {
      this.counts.replacedConnections += 1;
      this.end(previous, INGEST_CLOSE.replaced, "replaced");
    }

    log.info(
      { deviceId: connection.deviceId, sessionId: connection.sessionId },
      "relay connected",
    );

    socket.on("message", (data, isBinary) => {
      this.receive(live, data, isBinary, log);
    });

    socket.on("error", (error: Error & { code?: string }) => {
      if (error.code === "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH") {
        this.reject("oversized", log, live);
      }
    });

    socket.on("close", (code) => {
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
  }

  /**
   * Closes the device's live connection, for example after its owner revokes
   * it. Its rate budget is dropped too. Returns whether one was open.
   */
  disconnectDevice(deviceId: string): boolean {
    this.buckets.delete(deviceId);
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
    if (!this.take(live.deviceId, receivedAt)) {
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
        this.reject("invalid_message", log, live);
        return;
      }
      // The relay is too old or too new to talk to this server at all.
      this.reject("unsupported_version", log, live);
      this.sendVersionError(live, parsed);
      this.end(live, INGEST_CLOSE.policyViolation, parsed.code);
      return;
    }

    const message = parsed.message;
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

  private take(deviceId: string, now: number): boolean {
    const { messagesPerSecond, burst } = this.limits;
    const bucket = this.buckets.get(deviceId) ?? {
      tokens: burst,
      updatedAt: now,
    };
    const refill = ((now - bucket.updatedAt) / 1000) * messagesPerSecond;
    bucket.tokens = Math.min(burst, bucket.tokens + refill);
    bucket.updatedAt = now;
    this.buckets.set(deviceId, bucket);
    if (bucket.tokens < 1) {
      return false;
    }
    bucket.tokens -= 1;
    return true;
  }

  private reject(
    reason: IngestRejectReason,
    log: FastifyBaseLogger,
    live: LiveConnection,
  ): void {
    this.counts.rejected[reason] += 1;
    log.debug(
      { reason, deviceId: live.deviceId, sessionId: live.sessionId },
      "relay message rejected",
    );
  }

  private sendVersionError(
    live: LiveConnection,
    decision: RejectedVersionDecision,
  ): void {
    const error = {
      version: CURRENT_PROTOCOL_VERSION,
      type: "error",
      streamId: "server",
      sessionId: live.sessionId,
      seq: live.serverSeq,
      sentAt: new Date().toISOString(),
      payload: {
        code: decision.code,
        message: decision.message,
        rejectedVersion: decision.rejectedVersion,
        currentVersion: decision.currentVersion,
        acceptedVersions: [...decision.acceptedVersions],
      },
    };
    live.serverSeq += 1;
    live.socket.send(JSON.stringify(error));
  }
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
