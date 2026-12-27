import {
  type ApiLap,
  type ApiLiveTicket,
  type ApiMe,
  type ApiPairingCode,
  type ApiRelayDevice,
  type ApiSession,
  type ApiShareLink,
  type ApiShareLinkCreated,
  type ApiShareLiveTicket,
  apiErrorSchema,
  apiFramePageSchema,
  apiLapListSchema,
  apiLiveTicketSchema,
  apiMeSchema,
  apiPairingCodeSchema,
  apiRelayDeviceListSchema,
  apiSessionListSchema,
  apiSessionSchema,
  apiShareLinkCreatedSchema,
  apiShareLinkListSchema,
  apiShareLiveTicketSchema,
  type RelayRawFrameMessage,
  relayRawFrameMessageSchema,
} from "@pitcrew/protocol";

export class ApiError extends Error {
  override name = "ApiError";

  constructor(
    readonly status: number,
    readonly requestId: string | null,
  ) {
    super(`API request failed with ${status}`);
  }
}

/** The API URL is not configured, so no request was sent. */
export class ApiUnavailableError extends Error {
  override name = "ApiUnavailableError";
}

/** Query for `GET /api/sessions/:id/frames`. Unset fields use the server's defaults. */
export interface FrameQuery {
  /** First iRacing `Lap` value to include. */
  fromLap?: number;
  /** Last iRacing `Lap` value to include. */
  toLap?: number;
  /**
   * Also return the last N frames of lap `fromLap - 1` and the first N of
   * lap `toLap + 1`, 0 to `MAX_NEIGHBOUR_FRAMES`. The read ends after those N.
   */
  neighbourFrames?: number;
  /** Keep every nth matching frame, 1 to 1000. */
  every?: number;
  /** Frames per page, 1 to 5000. The server's default is 500. */
  limit?: number;
  /** The previous page's `nextCursor`. */
  cursor?: string | null;
}

export interface FramePage {
  /** The page's raw frames in recorded order. Other message types are left out. */
  frames: RelayRawFrameMessage[];
  nextCursor: string | null;
}

export interface ApiClientOptions {
  baseUrl: string | null;
  /** The Clerk session token, or null when signed out. */
  getToken: () => Promise<string | null>;
  fetch?: typeof fetch;
}

export interface ApiClient {
  me(): Promise<ApiMe>;
  sessions(): Promise<ApiSession[]>;
  session(id: string): Promise<ApiSession>;
  laps(sessionId: string): Promise<ApiLap[]>;
  /** One page of a recording's frames. */
  frames(sessionId: string, query?: FrameQuery): Promise<FramePage>;
  deleteSession(id: string): Promise<void>;
  relayDevices(): Promise<ApiRelayDevice[]>;
  createPairingCode(): Promise<ApiPairingCode>;
  revokeRelayDevice(id: string): Promise<void>;
  /** A 30-second ticket for the owner's live socket. */
  liveTicket(sessionId: string): Promise<ApiLiveTicket>;
  /** Trades a share code for a spectator ticket. Needs no sign-in. */
  shareLiveTicket(code: string): Promise<ApiShareLiveTicket>;
  shareLinks(sessionId: string): Promise<ApiShareLink[]>;
  /** The code is returned only from this call. */
  createShareLink(sessionId: string): Promise<ApiShareLinkCreated>;
  revokeShareLink(id: string): Promise<void>;
}

/**
 * Typed client for the signed-in REST API. Every response is parsed with the
 * shared schemas in `@pitcrew/protocol`. Requests never follow redirects or
 * use the browser cache, since every answer is per-user.
 */
export function createApiClient(options: ApiClientOptions): ApiClient {
  const send = options.fetch ?? fetch;

  async function request(
    method: "GET" | "POST" | "DELETE",
    path: string,
    body?: unknown,
  ): Promise<Response> {
    if (options.baseUrl === null) {
      throw new ApiUnavailableError("NEXT_PUBLIC_API_URL is not set");
    }
    const token = await options.getToken();
    const headers: Record<string, string> = { accept: "application/json" };
    if (token !== null) {
      headers.authorization = `Bearer ${token}`;
    }
    const init: RequestInit = {
      method,
      headers,
      cache: "no-store",
      redirect: "error",
    };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const response = await send(`${options.baseUrl}${path}`, init);
    if (!response.ok) {
      throw new ApiError(response.status, await requestIdOf(response));
    }
    return response;
  }

  async function json<T>(
    method: "GET" | "POST",
    path: string,
    schema: { parse(value: unknown): T },
    body?: unknown,
  ): Promise<T> {
    const response = await request(method, path, body);
    return schema.parse(await response.json());
  }

  const id = (value: string) => encodeURIComponent(value);

  return {
    me: () => json("GET", "/api/me", apiMeSchema),
    sessions: async () =>
      (await json("GET", "/api/sessions", apiSessionListSchema)).sessions,
    session: (sessionId) =>
      json("GET", `/api/sessions/${id(sessionId)}`, apiSessionSchema),
    laps: async (sessionId) =>
      (
        await json(
          "GET",
          `/api/sessions/${id(sessionId)}/laps`,
          apiLapListSchema,
        )
      ).laps,
    frames: async (sessionId, query = {}) => {
      const page = await json(
        "GET",
        `/api/sessions/${id(sessionId)}/frames${frameQueryString(query)}`,
        apiFramePageSchema,
      );
      return {
        frames: page.frames
          .filter(isRawFrame)
          .map((frame) => relayRawFrameMessageSchema.parse(frame)),
        nextCursor: page.nextCursor,
      };
    },
    deleteSession: async (sessionId) => {
      await request("DELETE", `/api/sessions/${id(sessionId)}`);
    },
    relayDevices: async () =>
      (await json("GET", "/api/relay/devices", apiRelayDeviceListSchema))
        .devices,
    createPairingCode: () =>
      json("POST", "/api/relay/pairing-codes", apiPairingCodeSchema),
    revokeRelayDevice: async (deviceId) => {
      await request("DELETE", `/api/relay/devices/${id(deviceId)}`);
    },
    liveTicket: (sessionId) =>
      json(
        "POST",
        `/api/sessions/${id(sessionId)}/live-ticket`,
        apiLiveTicketSchema,
      ),
    shareLiveTicket: (code) =>
      json("POST", "/share/live-ticket", apiShareLiveTicketSchema, { code }),
    shareLinks: async (sessionId) =>
      (
        await json(
          "GET",
          `/api/sessions/${id(sessionId)}/share-links`,
          apiShareLinkListSchema,
        )
      ).links,
    createShareLink: (sessionId) =>
      json(
        "POST",
        `/api/sessions/${id(sessionId)}/share-links`,
        apiShareLinkCreatedSchema,
        null,
      ),
    revokeShareLink: async (linkId) => {
      await request("DELETE", `/api/share-links/${id(linkId)}`);
    },
  };
}

function frameQueryString(query: FrameQuery): string {
  const params = new URLSearchParams();
  for (const key of [
    "fromLap",
    "toLap",
    "neighbourFrames",
    "every",
    "limit",
  ] as const) {
    const value = query[key];
    if (value !== undefined) {
      params.set(key, String(value));
    }
  }
  if (query.cursor != null) {
    params.set("cursor", query.cursor);
  }
  const text = params.toString();
  return text.length === 0 ? "" : `?${text}`;
}

/**
 * Recordings also hold `session.info` and may gain other types. Only raw
 * frames are read; each one is still checked against the protocol schema.
 */
function isRawFrame(item: unknown): boolean {
  return (
    typeof item === "object" &&
    item !== null &&
    (item as { type?: unknown }).type === "relay.raw_frame"
  );
}

async function requestIdOf(response: Response): Promise<string | null> {
  const header = response.headers.get("x-request-id");
  try {
    const body = apiErrorSchema.safeParse(await response.json());
    return body.success ? body.data.requestId : header;
  } catch {
    return header;
  }
}
