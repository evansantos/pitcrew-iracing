import { createHash, createHmac } from "node:crypto";

export interface ObjectStore {
  put(key: string, body: Uint8Array, contentType: string): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
  delete(key: string): Promise<void>;
  list(prefix: string): Promise<string[]>;
}

/** In-process stand-in. Tests use it; production uses S3-compatible storage. */
export class MemoryObjectStore implements ObjectStore {
  readonly objects = new Map<string, Uint8Array>();

  async put(
    key: string,
    body: Uint8Array,
    _contentType: string,
  ): Promise<void> {
    this.objects.set(key, body);
  }

  async get(key: string): Promise<Uint8Array | null> {
    return this.objects.get(key) ?? null;
  }

  async delete(key: string): Promise<void> {
    this.objects.delete(key);
  }

  async list(prefix: string): Promise<string[]> {
    return [...this.objects.keys()]
      .filter((key) => key.startsWith(prefix))
      .sort();
  }
}

export interface S3ObjectStorageConfig {
  bucket: string;
  region: string;
  endpoint: string | null;
  accessKeyId: string;
  secretAccessKey: string;
}

/**
 * How long one storage request may take, body included. Node's own limit is
 * about five minutes, and a recording's queue waits for its upload, so one
 * unanswered request would stall that recording and a shutdown flush.
 */
export const OBJECT_STORE_TIMEOUT_MS = 10_000;

interface FetchInit {
  method: string;
  headers: Record<string, string>;
  body?: Uint8Array;
  signal?: AbortSignal;
}

type FetchImpl = (
  url: string,
  init: FetchInit,
) => Promise<{ status: number; body: Uint8Array }>;

/**
 * S3-compatible store over HTTP, signed with AWS Signature Version 4.
 * No SDK. A custom endpoint uses path-style URLs (MinIO and other stores).
 */
export class S3ObjectStore implements ObjectStore {
  constructor(
    private readonly config: S3ObjectStorageConfig,
    private readonly fetchImpl: FetchImpl = defaultFetch,
    private readonly now: () => Date = () => new Date(),
    private readonly timeoutMs = OBJECT_STORE_TIMEOUT_MS,
  ) {}

  async put(key: string, body: Uint8Array, contentType: string): Promise<void> {
    const response = await this.request("PUT", key, body, { contentType });
    if (response.status >= 300) {
      throw new Error(`object store put failed (${response.status})`);
    }
  }

  async get(key: string): Promise<Uint8Array | null> {
    const response = await this.request("GET", key, new Uint8Array());
    if (response.status === 404) {
      return null;
    }
    if (response.status >= 300) {
      throw new Error(`object store get failed (${response.status})`);
    }
    return response.body;
  }

  async delete(key: string): Promise<void> {
    const response = await this.request("DELETE", key, new Uint8Array());
    if (response.status === 404 || response.status < 300) {
      return;
    }
    throw new Error(`object store delete failed (${response.status})`);
  }

  async list(prefix: string): Promise<string[]> {
    const keys: string[] = [];
    let token: string | null = null;
    do {
      const query = new URLSearchParams({ "list-type": "2", prefix });
      if (token !== null) {
        query.set("continuation-token", token);
      }
      const response = await this.request("GET", "", new Uint8Array(), {
        query,
      });
      if (response.status >= 300) {
        throw new Error(`object store list failed (${response.status})`);
      }
      const page = parseList(new TextDecoder().decode(response.body));
      keys.push(...page.keys);
      token = page.truncated ? page.token : null;
    } while (token !== null);
    return keys.sort();
  }

  private request(
    method: string,
    key: string,
    body: Uint8Array,
    options: { contentType?: string; query?: URLSearchParams } = {},
  ) {
    const signed = signS3Request({
      method,
      key,
      body,
      contentType: options.contentType ?? null,
      query: options.query ?? new URLSearchParams(),
      config: this.config,
      now: this.now(),
    });
    return this.fetchImpl(signed.url, {
      method,
      headers: signed.headers,
      body: method === "GET" || method === "DELETE" ? undefined : body,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
  }
}

export interface SignedS3Request {
  url: string;
  headers: Record<string, string>;
}

export function signS3Request(input: {
  method: string;
  key: string;
  body: Uint8Array;
  contentType: string | null;
  query: URLSearchParams;
  config: S3ObjectStorageConfig;
  now: Date;
}): SignedS3Request {
  const amzDate = amzTimestamp(input.now);
  const date = amzDate.slice(0, 8);
  const payloadHash = sha256(input.body);
  const target = requestTarget(input.config, input.key);
  const headers: Array<[string, string]> = [
    ["host", target.host],
    ["x-amz-content-sha256", payloadHash],
    ["x-amz-date", amzDate],
  ];
  if (input.contentType !== null) {
    headers.push(["content-type", input.contentType]);
  }
  headers.sort((left, right) => (left[0] < right[0] ? -1 : 1));
  const canonicalHeaders = headers
    .map(([name, value]) => `${name}:${value.trim()}\n`)
    .join("");
  const signedHeaderNames = headers.map(([name]) => name).join(";");
  const canonical = [
    input.method,
    target.path,
    canonicalQuery(input.query),
    canonicalHeaders,
    signedHeaderNames,
    payloadHash,
  ].join("\n");
  const scope = `${date}/${input.config.region}/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    scope,
    sha256(canonical),
  ].join("\n");
  const signature = hmacSha256(
    signingKey(input.config.secretAccessKey, date, input.config.region),
    stringToSign,
  ).toString("hex");
  const url = `${target.origin}${target.path}${
    canonicalQuery(input.query) === "" ? "" : `?${canonicalQuery(input.query)}`
  }`;
  return {
    url,
    headers: {
      ...Object.fromEntries(headers),
      authorization: `AWS4-HMAC-SHA256 Credential=${input.config.accessKeyId}/${scope}, SignedHeaders=${signedHeaderNames}, Signature=${signature}`,
    },
  };
}

function requestTarget(
  config: S3ObjectStorageConfig,
  key: string,
): { origin: string; host: string; path: string } {
  const encodedKey = key
    .split("/")
    .map((part) => awsEncode(part))
    .join("/");
  if (config.endpoint === null) {
    const host = `${config.bucket}.s3.${config.region}.amazonaws.com`;
    return {
      origin: `https://${host}`,
      host,
      path: `/${encodedKey}`,
    };
  }
  const endpoint = new URL(config.endpoint);
  const path = `/${awsEncode(config.bucket)}/${encodedKey}`.replace(/\/$/, "");
  return { origin: endpoint.origin, host: endpoint.host, path: path || "/" };
}

function canonicalQuery(query: URLSearchParams): string {
  return [...query.entries()]
    .map(([key, value]) => [awsEncode(key), awsEncode(value)] as const)
    .sort((left, right) =>
      left[0] < right[0]
        ? -1
        : left[0] > right[0]
          ? 1
          : left[1] < right[1]
            ? -1
            : 1,
    )
    .map(([key, value]) => `${key}=${value}`)
    .join("&");
}

function signingKey(secret: string, date: string, region: string): Buffer {
  const dateKey = hmacSha256(`AWS4${secret}`, date);
  const regionKey = hmacSha256(dateKey, region);
  const serviceKey = hmacSha256(regionKey, "s3");
  return hmacSha256(serviceKey, "aws4_request");
}

function hmacSha256(key: string | Buffer, value: string): Buffer {
  return createHmac("sha256", key).update(value).digest();
}

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function awsEncode(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function amzTimestamp(now: Date): string {
  return now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
}

function parseList(xml: string): {
  keys: string[];
  truncated: boolean;
  token: string | null;
} {
  const keys = [...xml.matchAll(/<Key>([^<]*)<\/Key>/g)].map((match) =>
    decodeXml(match[1] ?? ""),
  );
  const token = xml.match(
    /<NextContinuationToken>([^<]*)<\/NextContinuationToken>/,
  )?.[1];
  return {
    keys,
    truncated: /<IsTruncated>true<\/IsTruncated>/.test(xml),
    token: token === undefined ? null : decodeXml(token),
  };
}

function decodeXml(value: string): string {
  return value
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

async function defaultFetch(
  url: string,
  init: FetchInit,
): Promise<{ status: number; body: Uint8Array }> {
  const response = await fetch(url, {
    method: init.method,
    headers: init.headers,
    body: init.body === undefined ? undefined : Buffer.from(init.body),
    signal: init.signal,
  });
  return {
    status: response.status,
    body: new Uint8Array(await response.arrayBuffer()),
  };
}
