import { defineConfig } from "vitest/config";

/** Tests of the proof tooling itself. The proofs in `tests/` need a browser. */
export default defineConfig({ test: { include: ["src/**/*.test.ts"] } });
