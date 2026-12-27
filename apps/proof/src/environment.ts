import { type ChildProcess, spawn } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { startTestDatabase } from "../../server/src/db/test-database.js";
import { API_PORT, API_URL, WEB_PORT, WEB_URL } from "./addresses.js";
import { EVIDENCE_DIR, REPO_ROOT } from "./paths.js";

const READY_TIMEOUT_MS = 60_000;

/**
 * Starts a throwaway database, the built server and the built web app, and
 * waits until both answer. The returned function stops only what this started
 * and leaves the evidence in place.
 */
export default async function startEnvironment(): Promise<() => Promise<void>> {
  rmSync(EVIDENCE_DIR, { recursive: true, force: true });
  mkdirSync(EVIDENCE_DIR, { recursive: true });

  const serverEntry = join(REPO_ROOT, "apps/server/dist/index.js");
  const webBuild = join(REPO_ROOT, "apps/web/.next/BUILD_ID");
  for (const file of [serverEntry, webBuild]) {
    if (!existsSync(file)) {
      throw new Error(`${file} is missing. Run \`pnpm proof\` from the root.`);
    }
  }
  for (const port of [WEB_PORT, API_PORT]) {
    if (await isListening(port)) {
      throw new Error(
        `Port ${port} is taken, so this run would test someone else's app.`,
      );
    }
  }

  const children: ChildProcess[] = [];
  const database = await startTestDatabase();
  const stop = async () => {
    await Promise.all(children.map(stopChild));
    await database.close();
  };

  try {
    children.push(
      run("server", [serverEntry], join(REPO_ROOT, "apps/server"), {
        // Development mode: production needs Clerk and object storage keys.
        NODE_ENV: "development",
        HOST: "localhost",
        PORT: String(API_PORT),
        CORS_ORIGINS: WEB_URL,
        DATABASE_URL: database.databaseUrl,
      }),
      run(
        "web",
        ["node_modules/next/dist/bin/next", "start", "--port", `${WEB_PORT}`],
        join(REPO_ROOT, "apps/web"),
        { NODE_ENV: "production", NEXT_TELEMETRY_DISABLED: "1" },
      ),
    );
    await Promise.all([
      waitFor(`${API_URL}/readyz`, children),
      waitFor(`${WEB_URL}/en`, children),
    ]);
  } catch (error) {
    await stop();
    throw error;
  }

  // Tests seed their own users through this. It names a throwaway database.
  process.env.PROOF_DATABASE_URL = database.databaseUrl;
  return stop;
}

/** Runs a Node program with only the environment it is given. */
function run(
  name: string,
  args: string[],
  cwd: string,
  env: Record<string, string>,
): ChildProcess {
  const child = spawn(process.execPath, args, {
    cwd,
    env: { PATH: process.env.PATH ?? "", ...env } as NodeJS.ProcessEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const log = createWriteStream(join(EVIDENCE_DIR, `${name}.log`));
  child.stdout?.pipe(log, { end: false });
  child.stderr?.pipe(log, { end: false });
  return child;
}

async function waitFor(url: string, children: ChildProcess[]): Promise<void> {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const dead = children.find((child) => child.exitCode !== null);
    if (dead !== undefined) {
      throw new Error(
        `A process exited with ${dead.exitCode} before ${url} answered. Its log is in ${EVIDENCE_DIR}.`,
      );
    }
    const response = await fetch(url).catch(() => null);
    if (response?.ok) {
      return;
    }
    await sleep(250);
  }
  throw new Error(`${url} did not answer within ${READY_TIMEOUT_MS} ms`);
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
  await exited;
  clearTimeout(timer);
}

function isListening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ port, host: "localhost" });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}
