import { pathToFileURL } from "node:url";
import { start } from "./start.js";

/**
 * Dev entry only. Sets NODE_ENV to development when it is unset.
 * HOST, PORT, LOG_LEVEL, and CORS stay on the Zod defaults.
 * Production startup goes through index.ts and does not call this.
 */
export function withDevNodeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (env.NODE_ENV !== undefined) {
    return env;
  }
  return { ...env, NODE_ENV: "development" };
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) {
    return false;
  }
  return import.meta.url === pathToFileURL(entry).href;
}

if (isDirectRun()) {
  start(withDevNodeEnv(process.env)).catch((error: unknown) => {
    const message =
      error instanceof Error ? error.message : "Server failed to start";
    console.error(message);
    process.exit(1);
  });
}
