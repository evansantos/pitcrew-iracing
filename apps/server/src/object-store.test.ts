import { createHash, createHmac } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  type S3ObjectStorageConfig,
  S3ObjectStore,
  signS3Request,
} from "./object-store.js";

const config: S3ObjectStorageConfig = {
  bucket: "examplebucket",
  region: "us-east-1",
  endpoint: null,
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
};

describe("signS3Request", () => {
  it("signs a GET with AWS Signature Version 4", () => {
    const signed = signS3Request({
      method: "GET",
      key: "test.txt",
      body: new Uint8Array(),
      contentType: null,
      query: new URLSearchParams(),
      config,
      now: new Date("2013-05-24T00:00:00.000Z"),
    });
    expect(signed.url).toBe(
      "https://examplebucket.s3.us-east-1.amazonaws.com/test.txt",
    );
    expect(signed.headers["x-amz-date"]).toBe("20130524T000000Z");
    expect(signed.headers["x-amz-content-sha256"]).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(signed.headers.authorization).toContain(
      `Signature=${referenceSignature()}`,
    );
  });

  it("uses a path-style URL when an endpoint is set", () => {
    const signed = signS3Request({
      method: "PUT",
      key: "owner/sessions/one/chunks/000000.ndjson.gz",
      body: new Uint8Array([1, 2, 3]),
      contentType: "application/gzip",
      query: new URLSearchParams(),
      config: { ...config, endpoint: "http://127.0.0.1:9000" },
      now: new Date("2013-05-24T00:00:00.000Z"),
    });
    expect(signed.url).toBe(
      "http://127.0.0.1:9000/examplebucket/owner/sessions/one/chunks/000000.ndjson.gz",
    );
    expect(signed.headers["content-type"]).toBe("application/gzip");
    expect(signed.headers.host).toBe("127.0.0.1:9000");
  });
});

describe("S3ObjectStore", () => {
  it("puts, reads, lists, and treats a missing object as empty", async () => {
    const objects = new Map<string, Uint8Array>();
    const calls: string[] = [];
    const store = new S3ObjectStore(
      { ...config, endpoint: "http://127.0.0.1:9000" },
      async (url, init) => {
        calls.push(`${init.method} ${url}`);
        const path = new URL(url).pathname;
        if (init.method === "PUT" && init.body !== undefined) {
          objects.set(path, init.body);
          return { status: 200, body: new Uint8Array() };
        }
        if (init.method === "GET" && url.includes("list-type=2")) {
          const keys = [...objects.keys()].map(
            (key) =>
              `<Contents><Key>${key.slice("/examplebucket/".length)}</Key></Contents>`,
          );
          const xml = `<ListBucketResult><IsTruncated>false</IsTruncated>${keys.join("")}</ListBucketResult>`;
          return { status: 200, body: new TextEncoder().encode(xml) };
        }
        if (init.method === "GET") {
          const body = objects.get(path);
          return body === undefined
            ? { status: 404, body: new Uint8Array() }
            : { status: 200, body };
        }
        if (init.method === "DELETE") {
          objects.delete(path);
          return { status: 204, body: new Uint8Array() };
        }
        return { status: 500, body: new Uint8Array() };
      },
      () => new Date("2013-05-24T00:00:00.000Z"),
    );
    await store.put("a/b", new Uint8Array([7]), "application/gzip");
    expect(await store.get("a/b")).toEqual(new Uint8Array([7]));
    expect(await store.get("missing")).toBeNull();
    expect(await store.list("a/")).toEqual(["a/b"]);
    await store.delete("a/b");
    expect(calls.some((call) => call.startsWith("DELETE "))).toBe(true);
  });
});

/**
 * An S3 stand-in over real HTTP. It checks each signature from the request as
 * it arrived, not with `signS3Request`, and pages lists like ListObjectsV2.
 */
class FakeS3 {
  readonly objects = new Map<string, Buffer>();
  readonly refused: string[] = [];
  lists = 0;
  /** Set to answer every request with this status. */
  status: number | null = null;
  /** Set to never answer. */
  hang = false;
  private readonly server = createServer((request, response) => {
    const parts: Buffer[] = [];
    request.on("data", (part: Buffer) => parts.push(part));
    request.on("end", () => {
      this.answer(request, response, Buffer.concat(parts));
    });
  });

  constructor(private readonly pageSize: number) {}

  async start(): Promise<string> {
    await new Promise<void>((resolve) => {
      this.server.listen(0, "127.0.0.1", resolve);
    });
    const { port } = this.server.address() as AddressInfo;
    return `http://127.0.0.1:${port}`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }

  private answer(
    request: IncomingMessage,
    response: ServerResponse,
    body: Buffer,
  ): void {
    if (this.hang) {
      return;
    }
    if (!signatureMatches(request, body)) {
      this.refused.push(`${request.method} ${request.url}`);
      response.writeHead(403).end();
      return;
    }
    if (this.status !== null) {
      response.writeHead(this.status).end("<Error/>");
      return;
    }
    const url = new URL(request.url ?? "", "http://s3");
    const key = decodeURIComponent(url.pathname).replace(
      /^\/examplebucket\/?/,
      "",
    );
    if (request.method === "PUT") {
      this.objects.set(key, body);
      response.writeHead(200).end();
    } else if (request.method === "DELETE") {
      this.objects.delete(key);
      response.writeHead(204).end();
    } else if (url.searchParams.get("list-type") === "2") {
      this.lists += 1;
      response.writeHead(200).end(this.listPage(url.searchParams));
    } else {
      const found = this.objects.get(key);
      response.writeHead(found === undefined ? 404 : 200).end(found);
    }
  }

  private listPage(query: URLSearchParams): string {
    const keys = [...this.objects.keys()]
      .filter((key) => key.startsWith(query.get("prefix") ?? ""))
      .sort();
    // The token holds characters that need escaping in XML and in a query.
    const token = query.get("continuation-token");
    const from =
      token === null ? 0 : Number(token.replace("a+/=&<", "") || "NaN");
    const next = from + this.pageSize;
    const page = keys
      .slice(from, next)
      .map((key) => `<Contents><Key>${escapeXml(key)}</Key></Contents>`)
      .join("");
    const more =
      next < keys.length
        ? `<IsTruncated>true</IsTruncated><NextContinuationToken>${escapeXml(`a+/=&<${next}`)}</NextContinuationToken>`
        : "<IsTruncated>false</IsTruncated>";
    return `<?xml version="1.0"?><ListBucketResult>${more}${page}</ListBucketResult>`;
  }
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function signatureMatches(request: IncomingMessage, body: Buffer): boolean {
  const hash = (value: string | Buffer) =>
    createHash("sha256").update(value).digest("hex");
  const hmac = (key: string | Buffer, value: string) =>
    createHmac("sha256", key).update(value).digest();
  const match =
    /Credential=[^/]+\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]+)/.exec(
      request.headers.authorization ?? "",
    );
  const [, date = "", region = "", names = "", signature] = match ?? [];
  const payloadHash = String(request.headers["x-amz-content-sha256"]);
  const [path = "", query = ""] = (request.url ?? "").split("?");
  const canonical = [
    request.method,
    path,
    query.split("&").sort().join("&"),
    ...names
      .split(";")
      .map((name) => `${name}:${String(request.headers[name]).trim()}`),
    "",
    names,
    payloadHash,
  ].join("\n");
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    request.headers["x-amz-date"],
    `${date}/${region}/s3/aws4_request`,
    hash(canonical),
  ].join("\n");
  const key = hmac(
    hmac(hmac(hmac(`AWS4${config.secretAccessKey}`, date), region), "s3"),
    "aws4_request",
  );
  return (
    hash(body) === payloadHash &&
    hmac(key, stringToSign).toString("hex") === signature
  );
}

describe("S3ObjectStore over HTTP", () => {
  let s3: FakeS3 | undefined;

  afterEach(async () => {
    await s3?.stop();
    s3 = undefined;
  });

  async function start(pageSize = 1000, timeoutMs?: number) {
    const server = new FakeS3(pageSize);
    s3 = server;
    const endpoint = await server.start();
    const store = new S3ObjectStore(
      { ...config, endpoint },
      undefined,
      undefined,
      timeoutMs,
    );
    return { server, store };
  }

  it("follows the continuation token until the last page", async () => {
    const { server, store } = await start(3);
    const keys = Array.from({ length: 8 }, (_, index) => `owner/${index}`);
    for (const key of keys) {
      server.objects.set(key, Buffer.from("x"));
    }
    server.objects.set("other/0", Buffer.from("x"));
    expect(await store.list("owner/")).toEqual(keys);
    // 8 keys in pages of 3.
    expect(server.lists).toBe(3);
    expect(server.refused).toEqual([]);
  });

  it("stores, reads, lists and deletes a key that needs escaping", async () => {
    const { server, store } = await start();
    const key = "owner/a b(1)*'!&<é>+=%.gz";
    await store.put(key, new Uint8Array([1, 2]), "application/gzip");
    expect([...server.objects.keys()]).toEqual([key]);
    expect(await store.get(key)).toEqual(new Uint8Array([1, 2]));
    expect(await store.list("owner/a b(1)*'!&<")).toEqual([key]);
    await store.delete(key);
    expect(server.objects.size).toBe(0);
    expect(server.refused).toEqual([]);
  });

  it("reads a missing object as null and deletes it quietly", async () => {
    const { server, store } = await start();
    expect(await store.get("owner/missing")).toBeNull();
    server.status = 404;
    await expect(store.delete("owner/missing")).resolves.toBeUndefined();
  });

  it("fails each call on a server error", async () => {
    const { server, store } = await start();
    server.status = 503;
    await expect(store.put("a", new Uint8Array(), "x")).rejects.toThrow(
      "put failed (503)",
    );
    await expect(store.get("a")).rejects.toThrow("get failed (503)");
    await expect(store.list("a")).rejects.toThrow("list failed (503)");
    await expect(store.delete("a")).rejects.toThrow("delete failed (503)");
  });

  it("gives up on a request the store never answers", async () => {
    const { server, store } = await start(1000, 50);
    server.hang = true;
    const timedOut = { name: "TimeoutError" };
    await expect(
      store.put("a", new Uint8Array([1]), "x"),
    ).rejects.toMatchObject(timedOut);
    await expect(store.get("a")).rejects.toMatchObject(timedOut);
    await expect(store.list("a")).rejects.toMatchObject(timedOut);
    await expect(store.delete("a")).rejects.toMatchObject(timedOut);
  });
});

/** Independent Signature V4 calculation for the GET example above. */
function referenceSignature(): string {
  const hash = (value: string) =>
    createHash("sha256").update(value).digest("hex");
  const hmac = (key: string | Buffer, value: string) =>
    createHmac("sha256", key).update(value).digest();
  const canonical = [
    "GET",
    "/test.txt",
    "",
    "host:examplebucket.s3.us-east-1.amazonaws.com",
    "x-amz-content-sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    "x-amz-date:20130524T000000Z",
    "",
    "host;x-amz-content-sha256;x-amz-date",
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  ].join("\n");
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    "20130524T000000Z",
    "20130524/us-east-1/s3/aws4_request",
    hash(canonical),
  ].join("\n");
  const dateKey = hmac(`AWS4${config.secretAccessKey}`, "20130524");
  const regionKey = hmac(dateKey, "us-east-1");
  const serviceKey = hmac(regionKey, "s3");
  const signingKey = hmac(serviceKey, "aws4_request");
  return hmac(signingKey, stringToSign).toString("hex");
}
