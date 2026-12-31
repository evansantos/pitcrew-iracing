import type { FastifyBaseLogger } from "fastify";
import type { WebSocket } from "ws";

/** How often every relay and viewer socket is pinged. */
export const HEARTBEAT_MS = 20_000;

/** `WebSocket.OPEN`. The `ws` import is types only. */
const OPEN = 1;

/**
 * Pings every socket and terminates one that sent nothing back since the last
 * ping. A peer that loses its network never closes its socket, so otherwise a
 * dead relay counts as connected and a dead spectator keeps their seat.
 *
 * Any message counts as a sign of life: a relay clearing a backlog on a slow
 * line can answer a ping late. Returns the stop function.
 */
export function startHeartbeat(
  server: { readonly clients: ReadonlySet<WebSocket> },
  log: FastifyBaseLogger,
  intervalMs: number = HEARTBEAT_MS,
): () => void {
  /** Pinged sockets, and whether each was heard from since. */
  const heard = new WeakMap<WebSocket, boolean>();
  const timer = setInterval(() => {
    for (const socket of server.clients) {
      if (socket.readyState !== OPEN) {
        continue;
      }
      const alive = heard.get(socket);
      if (alive === false) {
        log.info("socket missed its heartbeat");
        socket.terminate();
        continue;
      }
      if (alive === undefined) {
        const onHeard = () => {
          heard.set(socket, true);
        };
        socket.on("pong", onHeard);
        socket.on("message", onHeard);
      }
      heard.set(socket, false);
      socket.ping();
    }
  }, intervalMs);
  timer.unref();
  return () => {
    clearInterval(timer);
  };
}
