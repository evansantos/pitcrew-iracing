import { buildServer } from "./app.js";
import { loadConfig } from "./config.js";
import { installShutdown } from "./shutdown.js";

export async function start(env: NodeJS.ProcessEnv = process.env) {
  const config = loadConfig(env);
  const app = await buildServer(config);
  installShutdown(app);
  app.log.info({ nodeEnv: config.nodeEnv }, "server starting");
  await app.listen({ host: config.host, port: config.port });
  return app;
}
