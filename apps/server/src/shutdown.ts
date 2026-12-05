import type { FastifyInstance } from "fastify";

/** Active requests may outlive this. Idle keep-alive sockets are closed immediately. */
export const SHUTDOWN_DRAIN_MS = 10_000;

export async function closeServer(app: FastifyInstance): Promise<void> {
  app.markNotReady();
  await app.close();
}

/**
 * On SIGTERM or SIGINT, mark the process not ready, wait for in-flight
 * requests to finish, then exit. A connection that is still open when the
 * drain deadline passes is logged and the process exits 1. Listeners are
 * removed when the server closes.
 */
export function installShutdown(
  app: FastifyInstance,
  exit: (code: number) => void = process.exit,
  drainMs: number = SHUTDOWN_DRAIN_MS,
): void {
  let closing = false;

  const onSignal = (signal: NodeJS.Signals) => {
    if (closing) {
      return;
    }
    closing = true;
    app.log.info({ signal }, "shutting down");
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (code: number) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      exit(code);
    };
    timer = setTimeout(() => {
      app.log.error({ drainMs }, "shutdown drain deadline exceeded");
      finish(1);
    }, drainMs);
    closeServer(app)
      .then(() => {
        finish(0);
      })
      .catch((error: unknown) => {
        app.log.error({ err: error }, "shutdown failed");
        finish(1);
      });
  };

  const onTerm = () => {
    onSignal("SIGTERM");
  };
  const onInt = () => {
    onSignal("SIGINT");
  };
  process.on("SIGTERM", onTerm);
  process.on("SIGINT", onInt);

  app.addHook("onClose", async () => {
    process.off("SIGTERM", onTerm);
    process.off("SIGINT", onInt);
  });
}
