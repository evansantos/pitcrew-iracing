import type { FastifyInstance } from "fastify";

export async function closeServer(app: FastifyInstance): Promise<void> {
  app.markNotReady();
  await app.close();
}

/**
 * On SIGTERM or SIGINT, mark the process not ready, wait for in-flight
 * requests to finish, then exit. Listeners are removed when the server closes.
 */
export function installShutdown(
  app: FastifyInstance,
  exit: (code: number) => void = process.exit,
): void {
  let closing = false;

  const onSignal = (signal: NodeJS.Signals) => {
    if (closing) {
      return;
    }
    closing = true;
    app.log.info({ signal }, "shutting down");
    closeServer(app)
      .then(() => {
        exit(0);
      })
      .catch((error: unknown) => {
        app.log.error({ err: error }, "shutdown failed");
        exit(1);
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
