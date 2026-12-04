import Fastify, { type FastifyError, type FastifyInstance } from "fastify";

export interface BuildServerOptions {
  logLevel?: string;
}

export function buildServer(options: BuildServerOptions = {}): FastifyInstance {
  const app = Fastify({
    logger: {
      level: options.logLevel ?? "info",
    },
  });

  app.get("/health", async () => {
    return { status: "ok" };
  });

  app.setErrorHandler((error: FastifyError, request, reply) => {
    request.log.error({ err: error }, "request failed");
    const statusCode = error.statusCode ?? 500;
    const exposed = statusCode < 500;
    return reply.status(statusCode).send({
      error: exposed ? "request_error" : "internal_error",
      message: exposed ? error.message : "Internal server error",
    });
  });

  return app;
}
