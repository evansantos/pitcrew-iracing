export interface ServerConfig {
  host: string;
  port: number;
  logLevel: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const rawPort = env.PORT ?? "3001";
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("PORT must be an integer between 1 and 65535");
  }

  const host = env.HOST ?? "0.0.0.0";
  if (host.length === 0) {
    throw new Error("HOST must not be empty");
  }

  return {
    host,
    port,
    logLevel: env.LOG_LEVEL ?? "info",
  };
}
