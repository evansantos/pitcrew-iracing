import { isIP } from "node:net";
import { type ZodError, z } from "zod";
import type { S3ObjectStorageConfig } from "./object-store.js";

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
  /**
   * Which reverse proxies may name the client in `X-Forwarded-For`: how many
   * sit in front, or their addresses. Null trusts none.
   */
  trustProxy: number | string[] | null;
  databaseUrl: string;
  /** Direct URL for migrations. Null means use `databaseUrl`. */
  migrationDatabaseUrl: string | null;
  databasePoolMax: number;
  /** Days to keep a finished recording. Not 90; EVA-7 has not measured frame size. */
  recordingRetentionDays: number;
  /** Null uses in-memory storage outside production. Production requires this. */
  objectStorage: S3ObjectStorageConfig | null;
  /** Null when sign-in is not configured. buildServer refuses that in production. */
  auth: AuthConfig | null;
}

export interface AuthConfig {
  /** Clerk Frontend API URL. Must match the token's `iss` exactly. */
  issuer: string;
  jwksUrl: string;
  /** Origins allowed in the token's `azp` claim. */
  authorizedParties: string[];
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
  "TRUST_PROXY",
  "DATABASE_URL",
  "MIGRATION_DATABASE_URL",
  "DATABASE_POOL_MAX",
  "AUTH_ISSUER",
  "AUTH_JWKS_URL",
  "AUTH_AUTHORIZED_PARTIES",
  "RECORDING_RETENTION_DAYS",
  "OBJECT_STORAGE_BUCKET",
  "OBJECT_STORAGE_REGION",
  "OBJECT_STORAGE_ENDPOINT",
  "OBJECT_STORAGE_ACCESS_KEY_ID",
  "OBJECT_STORAGE_SECRET_ACCESS_KEY",
] as const;

/**
 * Process environment only. There is no .env file parser.
 * NODE_ENV and DATABASE_URL are required. DATABASE_URL must be a postgres URL.
 * HOST defaults to 127.0.0.1 so a local process does not listen on the LAN.
 * PORT defaults to 3001, LOG_LEVEL to info, CORS_ORIGINS to an empty
 * allowlist, and DATABASE_POOL_MAX to 10. The container image sets
 * HOST=0.0.0.0 and does not choose a database host. Migrations use one
 * connection and ignore the pool size. MIGRATION_DATABASE_URL, when set,
 * is the direct URL the migration CLI uses instead of DATABASE_URL.
 *
 * TRUST_PROXY is unset by default: rate limits then key on the connection's
 * own address, and `X-Forwarded-For` is ignored. Behind a proxy it names the
 * proxies to believe, as IPs or CIDRs, or how many there are.
 *
 * Sign-in: AUTH_ISSUER is the Clerk Frontend API URL (https). AUTH_JWKS_URL
 * defaults to the issuer's /.well-known/jwks.json. AUTH_AUTHORIZED_PARTIES is
 * the list of web origins allowed in a token's `azp`. Setting any of them
 * requires AUTH_ISSUER and AUTH_AUTHORIZED_PARTIES. The migration CLI does not
 * need them; the server refuses to start in production without them.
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
  TRUST_PROXY: z
    .string()
    .default("")
    .superRefine((value, ctx) => {
      if (parseTrustProxy(value) === undefined) {
        ctx.addIssue({ code: "custom", message: TRUST_PROXY_RULE });
      }
    })
    .transform((value) => parseTrustProxy(value) ?? null),
  DATABASE_URL: z.string().superRefine((value, ctx) => {
    if (!isPostgresUrl(value)) {
      ctx.addIssue({ code: "custom", message: "must be a postgres URL" });
    }
  }),
  MIGRATION_DATABASE_URL: z
    .string()
    .optional()
    .superRefine((value, ctx) => {
      if (value !== undefined && !isPostgresUrl(value)) {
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
  RECORDING_RETENTION_DAYS: z
    .string()
    .default("30")
    .superRefine((value, ctx) => {
      if (
        !/^[0-9]+$/.test(value) ||
        Number(value) < 1 ||
        Number(value) > 3650
      ) {
        ctx.addIssue({
          code: "custom",
          message: "must be a whole number of days from 1 to 3650",
        });
      }
    })
    .transform((value) => Number(value)),
  OBJECT_STORAGE_BUCKET: z.string().min(1).optional(),
  OBJECT_STORAGE_REGION: z.string().min(1).default("us-east-1"),
  OBJECT_STORAGE_ENDPOINT: z.string().optional(),
  OBJECT_STORAGE_ACCESS_KEY_ID: z.string().min(1).optional(),
  OBJECT_STORAGE_SECRET_ACCESS_KEY: z.string().min(1).optional(),
  AUTH_ISSUER: httpsUrl().optional(),
  AUTH_JWKS_URL: httpsUrl().optional(),
  AUTH_AUTHORIZED_PARTIES: z
    .string()
    .optional()
    .superRefine((value, ctx) => {
      if (value === undefined) {
        return;
      }
      const problem = corsOriginsProblem(value);
      if (problem !== null) {
        ctx.addIssue({ code: "custom", message: problem });
      }
    })
    .transform((value) =>
      value === undefined ? undefined : parseCorsOrigins(value),
    ),
});

/** Direct migration URL when set, otherwise the application URL. */
export function databaseUrlForMigration(config: ServerConfig): string {
  return config.migrationDatabaseUrl ?? config.databaseUrl;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const parsed = envSchema.safeParse(knownEnv(env));
  if (!parsed.success) {
    throw new ConfigError(formatConfigError(parsed.error));
  }

  const auth = authConfig(parsed.data);
  return {
    nodeEnv: parsed.data.NODE_ENV,
    host: parsed.data.HOST,
    port: parsed.data.PORT,
    logLevel: parsed.data.LOG_LEVEL,
    corsOrigins: parsed.data.CORS_ORIGINS,
    trustProxy: parsed.data.TRUST_PROXY,
    databaseUrl: parsed.data.DATABASE_URL,
    migrationDatabaseUrl: parsed.data.MIGRATION_DATABASE_URL ?? null,
    databasePoolMax: parsed.data.DATABASE_POOL_MAX,
    recordingRetentionDays: parsed.data.RECORDING_RETENTION_DAYS,
    objectStorage: objectStorageConfig(parsed.data),
    auth,
  };
}

function objectStorageConfig(data: {
  OBJECT_STORAGE_BUCKET?: string | undefined;
  OBJECT_STORAGE_REGION: string;
  OBJECT_STORAGE_ENDPOINT?: string | undefined;
  OBJECT_STORAGE_ACCESS_KEY_ID?: string | undefined;
  OBJECT_STORAGE_SECRET_ACCESS_KEY?: string | undefined;
}): S3ObjectStorageConfig | null {
  const bucket = data.OBJECT_STORAGE_BUCKET;
  const accessKeyId = data.OBJECT_STORAGE_ACCESS_KEY_ID;
  const secretAccessKey = data.OBJECT_STORAGE_SECRET_ACCESS_KEY;
  if (
    bucket === undefined &&
    accessKeyId === undefined &&
    secretAccessKey === undefined
  ) {
    return null;
  }
  const problems: string[] = [];
  if (bucket === undefined) {
    problems.push(
      "- OBJECT_STORAGE_BUCKET: is required when object storage is configured",
    );
  }
  if (accessKeyId === undefined) {
    problems.push(
      "- OBJECT_STORAGE_ACCESS_KEY_ID: is required when object storage is configured",
    );
  }
  if (secretAccessKey === undefined) {
    problems.push(
      "- OBJECT_STORAGE_SECRET_ACCESS_KEY: is required when object storage is configured",
    );
  }
  if (
    bucket === undefined ||
    accessKeyId === undefined ||
    secretAccessKey === undefined
  ) {
    throw new ConfigError(`Invalid server config:\n${problems.join("\n")}`);
  }
  return {
    bucket,
    region: data.OBJECT_STORAGE_REGION,
    endpoint: data.OBJECT_STORAGE_ENDPOINT ?? null,
    accessKeyId,
    secretAccessKey,
  };
}

function authConfig(data: {
  AUTH_ISSUER?: string | undefined;
  AUTH_JWKS_URL?: string | undefined;
  AUTH_AUTHORIZED_PARTIES?: string[] | undefined;
}): AuthConfig | null {
  const issuer = data.AUTH_ISSUER;
  const jwksUrl = data.AUTH_JWKS_URL;
  const parties = data.AUTH_AUTHORIZED_PARTIES;
  if (issuer === undefined && jwksUrl === undefined && parties === undefined) {
    return null;
  }
  const problems: string[] = [];
  if (issuer === undefined) {
    problems.push("- AUTH_ISSUER: is required when sign-in is configured");
  }
  if (parties === undefined || parties.length === 0) {
    problems.push(
      "- AUTH_AUTHORIZED_PARTIES: is required when sign-in is configured",
    );
  }
  if (issuer === undefined || parties === undefined || problems.length > 0) {
    throw new ConfigError(`Invalid server config:\n${problems.join("\n")}`);
  }
  return {
    issuer,
    jwksUrl: jwksUrl ?? defaultJwksUrl(issuer),
    authorizedParties: parties,
  };
}

function defaultJwksUrl(issuer: string): string {
  return `${issuer.replace(/\/+$/, "")}/.well-known/jwks.json`;
}

function httpsUrl() {
  return z.string().superRefine((value, ctx) => {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      ctx.addIssue({ code: "custom", message: "must be an https URL" });
      return;
    }
    if (
      url.protocol !== "https:" ||
      url.username !== "" ||
      url.password !== "" ||
      url.search !== "" ||
      url.hash !== ""
    ) {
      ctx.addIssue({ code: "custom", message: "must be an https URL" });
    }
  });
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

const TRUST_PROXY_RULE =
  "must be a number of proxies from 1 to 10, or a comma-separated list of proxy IPs or CIDRs no wider than /8 (IPv4) or /7 (IPv6)";

/**
 * Null when unset, undefined when invalid. There is no "trust everyone": any
 * client could then choose the address its rate limit is counted under.
 */
function parseTrustProxy(value: string): number | string[] | null | undefined {
  const trimmed = value.trim();
  if (trimmed === "") {
    return null;
  }
  if (/^[0-9]+$/.test(trimmed)) {
    const hops = Number(trimmed);
    return hops >= 1 && hops <= 10 ? hops : undefined;
  }
  const parts = trimmed.split(",").map((part) => part.trim());
  return parts.every(isProxyRange) ? parts : undefined;
}

function isProxyRange(value: string): boolean {
  const [address = "", prefix, ...rest] = value.split("/");
  const family = isIP(address);
  if (family === 0 || address.includes("%") || rest.length > 0) {
    return false;
  }
  if (prefix === undefined) {
    return true;
  }
  const [widest, longest] = family === 4 ? [8, 32] : [7, 128];
  return (
    /^[0-9]{1,3}$/.test(prefix) &&
    Number(prefix) >= widest &&
    Number(prefix) <= longest
  );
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
