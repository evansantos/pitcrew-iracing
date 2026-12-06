import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const serverRoot = fileURLToPath(new URL("..", import.meta.url));
const tsx = fileURLToPath(
  new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url),
);

function envWithoutConfig(
  overrides: Record<string, string> = {},
): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.NODE_ENV;
  delete env.HOST;
  delete env.PORT;
  delete env.LOG_LEVEL;
  delete env.CORS_ORIGINS;
  return { ...env, ...overrides };
}

function boot(
  env: NodeJS.ProcessEnv,
): Promise<{ code: number; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [tsx, "src/index.ts"], {
      cwd: serverRoot,
      env,
    });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`server boot timed out\n${stderr}`));
    }, 15_000);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stderr });
    });
  });
}

describe("server boot", () => {
  it("exits with a clear error when config is missing", async () => {
    const result = await boot(envWithoutConfig());

    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/Invalid server config:[\s\S]*NODE_ENV/);
  });

  it("exits with a clear error when DATABASE_URL is missing", async () => {
    const result = await boot(envWithoutConfig({ NODE_ENV: "test" }));

    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/Invalid server config:[\s\S]*DATABASE_URL/);
  });

  it("exits with a clear error when config is invalid", async () => {
    const result = await boot(
      envWithoutConfig({ NODE_ENV: "test", PORT: "nope" }),
    );

    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/Invalid server config:[\s\S]*PORT/);
  });
});
