import { type ChildProcess, execSync, spawn } from "node:child_process";
import { createWriteStream, mkdirSync, rmSync } from "node:fs";
import { createConnection, createServer, type Server } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  startTestDatabase,
  type TestDatabase,
} from "../../server/src/db/test-database.js";
import {
  API_PORT,
  API_URL,
  TURN_PORT,
  WEB_PORT,
  WEB_URL,
} from "./addresses.js";
import { readFeatureMap } from "./feature-map.js";
import { EVIDENCE_DIR, REPO_ROOT } from "./paths.js";

const READY_TIMEOUT_MS = 60_000;
const TURN_TIMEOUT_MS = 5 * 60_000;

/**
 * What the web app is built and started with. Next.js also reads a developer's
 * own `apps/web/.env.local`, but never over a value that is already set, and an
 * empty one counts. So every key that file may hold is named here.
 */
const WEB_ENV = {
  NEXT_PUBLIC_API_URL: API_URL,
  NEXT_PUBLIC_WS_URL: "",
  NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "",
  CLERK_SECRET_KEY: "",
};

/**
 * Builds, then starts a throwaway database, the built server and the built web app, and
 * waits until both answer. The returned function stops only what this started
 * and leaves the evidence in place.
 */
export default async function startEnvironment(): Promise<() => Promise<void>> {
  // A mistake in the map stops the run here, before the build and the wait.
  readFeatureMap();
  const turn = await takeTurn();
  rmSync(EVIDENCE_DIR, { recursive: true, force: true });
  mkdirSync(EVIDENCE_DIR, { recursive: true });
  const children: ChildProcess[] = [];
  let database: TestDatabase | undefined;
  const stop = async () => {
    await Promise.all(children.map(stopChild));
    await database?.close();
    await new Promise((resolve) => turn.close(resolve));
  };

  try {
    for (const port of [WEB_PORT, API_PORT]) {
      if (await isListening(port)) {
        throw new Error(
          `Port ${port} is taken by something that isn't a proof run. Nothing was tested. Stop it and run again.`,
        );
      }
    }
    build();
    database = await startTestDatabase();
    children.push(
      run("server", ["dist/index.js"], join(REPO_ROOT, "apps/server"), {
        // Development mode: production needs Clerk and object storage keys.
        NODE_ENV: "development",
        HOST: "localhost",
        PORT: String(API_PORT),
        CORS_ORIGINS: WEB_URL,
        DATABASE_URL: database.databaseUrl,
      }),
      run(
        "web",
        [
          "node_modules/next/dist/bin/next",
          "start",
          "--hostname",
          "localhost",
          "--port",
          `${WEB_PORT}`,
        ],
        join(REPO_ROOT, "apps/web"),
        { ...WEB_ENV, NODE_ENV: "production", NEXT_TELEMETRY_DISABLED: "1" },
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

/**
 * One proof run at a time per machine, because the ports are fixed. Agents in
 * separate worktrees queue here instead of failing on each other's app. The
 * turn is a listening port, so it ends with the process even after a crash.
 */
async function takeTurn(): Promise<Server> {
  const deadline = Date.now() + TURN_TIMEOUT_MS;
  let announced = false;
  while (Date.now() < deadline) {
    const server = createServer((socket) => socket.destroy());
    const taken = await new Promise<boolean>((resolve, reject) => {
      server.once("error", (error: NodeJS.ErrnoException) =>
        error.code === "EADDRINUSE" ? resolve(false) : reject(error),
      );
      server.listen(TURN_PORT, "127.0.0.1", () => resolve(true));
    });
    if (taken) {
      return server;
    }
    if (!announced) {
      announced = true;
      console.log("Waiting for another proof run on this machine to finish.");
    }
    await sleep(1000);
  }
  throw new Error(
    "Another proof run on this machine didn't finish in 5 minutes. Nothing was tested.",
  );
}

/**
 * Always builds, so a run never proves yesterday's code. Turbo makes it quick
 * when nothing changed. Next.js inlines the API address here.
 */
function build(): void {
  execSync(
    "pnpm exec turbo run build --filter=@pitcrew/server --filter=@pitcrew/web --output-logs=errors-only",
    {
      cwd: REPO_ROOT,
      env: { ...process.env, ...WEB_ENV },
      stdio: "inherit",
    },
  );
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
