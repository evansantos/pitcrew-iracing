import { type ZodError, z } from "zod";

const NODE_ENVS = ["development", "production", "test"] as const;
const LOG_LEVELS = [
  "fatal",
  "error",
  "warn",
  "info",
  "debug",
  "trace",
  "silent",
] as const;

export type NodeEnv = (typeof NODE_ENVS)[number];
export type LogLevel = (typeof LOG_LEVELS)[number];

export interface ServerConfig {
  nodeEnv: NodeEnv;
  host: string;
  port: number;
  logLevel: LogLevel;
  corsOrigins: string[];
  databaseUrl: string;
  databasePoolMax: number;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

const KNOWN_ENV = [
  "NODE_ENV",
  "HOST",
  "PORT",
  "LOG_LEVEL",
  "CORS_ORIGINS",
  "DATABASE_URL",
  "DATABASE_POOL_MAX",
] as const;

/**
 * Process environment only. There is no .env file parser.
 * NODE_ENV and DATABASE_URL are required. DATABASE_URL must be a postgres URL.
 * HOST defaults to 127.0.0.1 so a local process does not listen on the LAN.
 * PORT defaults to 3001, LOG_LEVEL to info, CORS_ORIGINS to an empty
 * allowlist, and DATABASE_POOL_MAX to 10. The container image sets
 * HOST=0.0.0.0 and does not choose a database host. Migrations use one
 * connection and ignore the pool size.
 */
const envSchema = z.object({
  NODE_ENV: z.enum(NODE_ENVS),
  HOST: z.string().min(1, "must not be empty").default("127.0.0.1"),
  PORT: z
    .string()
    .default("3001")
    .superRefine((value, ctx) => {
      if (!/^[0-9]+$/.test(value)) {
        ctx.addIssue({
          code: "custom",
          message: "must be an integer between 1 and 65535",
        });
        return;
      }
      const port = Number(value);
      if (port < 1 || port > 65535) {
        ctx.addIssue({
          code: "custom",
          message: "must be an integer between 1 and 65535",
        });
      }
    })
    .transform((value) => Number(value)),
  LOG_LEVEL: z.enum(LOG_LEVELS).default("info"),
  CORS_ORIGINS: z
    .string()
    .default("")
    .superRefine((value, ctx) => {
      const problem = corsOriginsProblem(value);
      if (problem !== null) {
        ctx.addIssue({ code: "custom", message: problem });
      }
    })
    .transform((value) => parseCorsOrigins(value)),
  DATABASE_URL: z.string().superRefine((value, ctx) => {
    if (!isPostgresUrl(value)) {
      ctx.addIssue({ code: "custom", message: "must be a postgres URL" });
    }
  }),
  DATABASE_POOL_MAX: z
    .string()
    .default("10")
    .superRefine((value, ctx) => {
      if (!/^[0-9]+$/.test(value)) {
        ctx.addIssue({
          code: "custom",
          message: "must be an integer between 1 and 100",
        });
        return;
      }
      const size = Number(value);
      if (size < 1 || size > 100) {
        ctx.addIssue({
          code: "custom",
          message: "must be an integer between 1 and 100",
        });
      }
    })
    .transform((value) => Number(value)),
});

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const parsed = envSchema.safeParse(knownEnv(env));
  if (!parsed.success) {
    throw new ConfigError(formatConfigError(parsed.error));
  }

  return {
    nodeEnv: parsed.data.NODE_ENV,
    host: parsed.data.HOST,
    port: parsed.data.PORT,
    logLevel: parsed.data.LOG_LEVEL,
    corsOrigins: parsed.data.CORS_ORIGINS,
    databaseUrl: parsed.data.DATABASE_URL,
    databasePoolMax: parsed.data.DATABASE_POOL_MAX,
  };
}

function isPostgresUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "postgres:" || url.protocol === "postgresql:";
  } catch {
    return false;
  }
}

function knownEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const input: Record<string, string> = {};
  for (const key of KNOWN_ENV) {
    const value = env[key];
    if (value !== undefined) {
      input[key] = value;
    }
  }
  return input;
}

function formatConfigError(error: ZodError): string {
  const lines = error.issues.map((issue) => {
    const path = issue.path.map(String).join(".");
    const label = path.length > 0 ? path : "config";
    return `- ${label}: ${issue.message}`;
  });
  return `Invalid server config:\n${lines.join("\n")}`;
}

function corsOriginsProblem(value: string): string | null {
  try {
    parseCorsOrigins(value);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : "is invalid";
  }
}

function parseCorsOrigins(value: string): string[] {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return [];
  }

  const parts = trimmed.split(",").map((part) => part.trim());
  if (parts.some((part) => part.length === 0)) {
    throw new Error("must not contain empty entries");
  }

  const origins: string[] = [];
  for (const part of parts) {
    if (part.includes("*")) {
      throw new Error("must be an explicit origin list and must not contain *");
    }
    let url: URL;
    try {
      url = new URL(part);
    } catch {
      throw new Error(`has an invalid origin "${part}"`);
    }
    const hasPath = url.pathname !== "/" && url.pathname !== "";
    const unsupported =
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.username !== "" ||
      url.password !== "" ||
      url.search !== "" ||
      url.hash !== "" ||
      hasPath;
    if (unsupported) {
      throw new Error(`has an invalid origin "${part}"`);
    }
    if (!origins.includes(url.origin)) {
      origins.push(url.origin);
    }
  }
  return origins;
}
