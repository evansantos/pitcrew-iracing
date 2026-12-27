import { describe, expect, it } from "vitest";
import { ApiError, ApiUnavailableError, createApiClient } from "./api";
import { live } from "./live/test-fixtures";

const ID = "6f1c2a8e-3b4d-4e5f-8a9b-0c1d2e3f4a5b";

function fakeFetch(respond: (url: string, init: RequestInit) => Response): {
  fetch: typeof fetch;
  calls: { url: string; init: RequestInit }[];
} {
  const calls: { url: string; init: RequestInit }[] = [];
  return {
    calls,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init: init ?? {} });
      return respond(url, init ?? {});
    }) as typeof fetch,
  };
}

function json(status: number, body: unknown, headers: HeadersInit = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

describe("createApiClient", () => {
  it("sends the session token and parses the response", async () => {
    const { fetch, calls } = fakeFetch(() =>
      json(200, {
        id: ID,
        locale: null,
        units: "imperial",
        createdAt: "2026-12-06T00:00:00.000Z",
      }),
    );
    const api = createApiClient({
      baseUrl: "https://api.pit.example",
      getToken: async () => "session-token",
      fetch,
    });
    expect((await api.me()).units).toBe("imperial");
    expect(calls[0]?.url).toBe("https://api.pit.example/api/me");
    expect(calls[0]?.init.headers).toMatchObject({
      authorization: "Bearer session-token",
    });
    expect(calls[0]?.init.cache).toBe("no-store");
    expect(calls[0]?.init.redirect).toBe("error");
  });

  it("sends no Authorization header when signed out", async () => {
    const { fetch, calls } = fakeFetch(() =>
      json(401, { error: "request_error", requestId: "req-1" }),
    );
    const api = createApiClient({
      baseUrl: "https://api.pit.example",
      getToken: async () => null,
      fetch,
    });
    await expect(api.sessions()).rejects.toMatchObject({
      name: "ApiError",
      status: 401,
      requestId: "req-1",
    });
    expect(calls[0]?.init.headers).not.toHaveProperty("authorization");
  });

  it("falls back to the request id header when the error body is not JSON", async () => {
    const { fetch } = fakeFetch(
      () =>
        new Response("bad gateway", {
          status: 502,
          headers: { "x-request-id": "req-2" },
        }),
    );
    const api = createApiClient({
      baseUrl: "https://api.pit.example",
      getToken: async () => null,
      fetch,
    });
    const error = await api.me().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 502, requestId: "req-2" });
  });

  it("refuses a response that does not match the shared schema", async () => {
    const { fetch } = fakeFetch(() => json(200, { sessions: [{ id: ID }] }));
    const api = createApiClient({
      baseUrl: "https://api.pit.example",
      getToken: async () => "t",
      fetch,
    });
    await expect(api.sessions()).rejects.toThrow();
  });

  it("encodes path ids and sends DELETE without a body", async () => {
    const { fetch, calls } = fakeFetch(
      () => new Response(null, { status: 204 }),
    );
    const api = createApiClient({
      baseUrl: "https://api.pit.example",
      getToken: async () => "t",
      fetch,
    });
    await api.revokeRelayDevice("a/b");
    expect(calls[0]?.url).toBe(
      "https://api.pit.example/api/relay/devices/a%2Fb",
    );
    expect(calls[0]?.init.method).toBe("DELETE");
    expect(calls[0]?.init.body).toBeUndefined();
  });

  it("sends nothing when the API URL is not configured", async () => {
    const { fetch, calls } = fakeFetch(() => json(200, {}));
    const api = createApiClient({
      baseUrl: null,
      getToken: async () => "t",
      fetch,
    });
    await expect(api.me()).rejects.toBeInstanceOf(ApiUnavailableError);
    expect(calls).toHaveLength(0);
  });

  it("asks for live tickets for an owner and for a share code", async () => {
    const { fetch, calls } = fakeFetch((url) =>
      json(
        201,
        url.endsWith("/share/live-ticket")
          ? {
              ticket: "plt_spectator",
              expiresAt: "2026-12-10T00:00:30.000Z",
              shareExpiresAt: "2026-12-10T04:00:00.000Z",
            }
          : { ticket: "plt_owner", expiresAt: "2026-12-10T00:00:30.000Z" },
      ),
    );
    const api = createApiClient({
      baseUrl: "https://api.pit.example",
      getToken: async () => null,
      fetch,
    });
    expect((await api.liveTicket("a/b")).ticket).toBe("plt_owner");
    expect(calls[0]?.url).toBe(
      "https://api.pit.example/api/sessions/a%2Fb/live-ticket",
    );
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.init.body).toBeUndefined();

    expect((await api.shareLiveTicket("ABCD-2345")).ticket).toBe(
      "plt_spectator",
    );
    expect(calls[1]?.url).toBe("https://api.pit.example/share/live-ticket");
    expect(calls[1]?.init.body).toBe(JSON.stringify({ code: "ABCD-2345" }));
    expect(calls[1]?.init.headers).toMatchObject({
      "content-type": "application/json",
    });
  });

  it("creates a share link with a null body and revokes by id", async () => {
    const link = {
      id: ID,
      sessionId: ID,
      expiresAt: "2026-12-10T04:00:00.000Z",
      maxViewers: 10,
      createdAt: "2026-12-10T00:00:00.000Z",
      revokedAt: null,
      code: "AB23CD",
    };
    const { fetch, calls } = fakeFetch((_url, init) => {
      if (init.method === "POST") {
        return json(201, link);
      }
      if (init.method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      return json(200, { links: [{ ...link, viewers: 1 }] });
    });
    const api = createApiClient({
      baseUrl: "https://api.pit.example",
      getToken: async () => "t",
      fetch,
    });
    expect((await api.createShareLink(ID)).code).toBe("AB23CD");
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.init.body).toBe("null");
    await api.revokeShareLink(ID);
    expect(calls[1]?.init.method).toBe("DELETE");
    expect(calls[1]?.url).toContain(`/api/share-links/${ID}`);
  });

  it("reads a page of frames and keeps only raw frames", async () => {
    const frame = live("relay.raw_frame", 3);
    const { fetch, calls } = fakeFetch(() =>
      json(200, {
        frames: [
          live("session.info", 0),
          frame,
          { type: "something.new", payload: {} },
        ],
        nextCursor: "1:20",
      }),
    );
    const api = createApiClient({
      baseUrl: "https://api.pit.example",
      getToken: async () => "t",
      fetch,
    });
    const page = await api.frames("a/b", {
      fromLap: 2,
      toLap: 2,
      neighbourFrames: 40,
      limit: 5000,
      cursor: "0:500",
    });
    expect(calls[0]?.url).toBe(
      "https://api.pit.example/api/sessions/a%2Fb/frames?fromLap=2&toLap=2&neighbourFrames=40&limit=5000&cursor=0%3A500",
    );
    expect(calls[0]?.init.method).toBe("GET");
    expect(page.nextCursor).toBe("1:20");
    expect(page.frames).toEqual([frame]);
  });

  it("sends no query for the server's defaults", async () => {
    const { fetch, calls } = fakeFetch(() =>
      json(200, { frames: [], nextCursor: null }),
    );
    const api = createApiClient({
      baseUrl: "https://api.pit.example",
      getToken: async () => "t",
      fetch,
    });
    expect(await api.frames(ID, { cursor: null })).toEqual({
      frames: [],
      nextCursor: null,
    });
    expect(calls[0]?.url).toBe(
      `https://api.pit.example/api/sessions/${ID}/frames`,
    );
  });

  it("refuses a raw frame that breaks the protocol", async () => {
    const frame = live("relay.raw_frame", 3);
    const { fetch } = fakeFetch(() =>
      json(200, {
        frames: [{ ...frame, payload: { ...frame.payload, Throttle: 2 } }],
        nextCursor: null,
      }),
    );
    const api = createApiClient({
      baseUrl: "https://api.pit.example",
      getToken: async () => "t",
      fetch,
    });
    await expect(api.frames(ID)).rejects.toThrow();
  });
});
