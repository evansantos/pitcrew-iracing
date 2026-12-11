import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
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
