import { start } from "./start.js";

start().catch((error: unknown) => {
  const message =
    error instanceof Error ? error.message : "Server failed to start";
  console.error(message);
  process.exit(1);
});
