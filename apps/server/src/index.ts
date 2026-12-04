import { buildServer } from "./app.js";
import { loadConfig } from "./config.js";

const config = loadConfig();
const app = buildServer({ logLevel: config.logLevel });

try {
  await app.listen({ host: config.host, port: config.port });
} catch (error) {
  app.log.error({ err: error }, "server failed to start");
  process.exit(1);
}
