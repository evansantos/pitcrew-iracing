import {
  type ApiLap,
  type ApiMe,
  type ApiPairingCode,
  type ApiRelayDevice,
  type ApiSession,
  apiErrorSchema,
  apiLapListSchema,
  apiMeSchema,
  apiPairingCodeSchema,
  apiRelayDeviceListSchema,
  apiSessionListSchema,
  apiSessionSchema,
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
  deleteSession(id: string): Promise<void>;
  relayDevices(): Promise<ApiRelayDevice[]>;
  createPairingCode(): Promise<ApiPairingCode>;
  revokeRelayDevice(id: string): Promise<void>;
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
  ): Promise<Response> {
    if (options.baseUrl === null) {
      throw new ApiUnavailableError("NEXT_PUBLIC_API_URL is not set");
    }
    const token = await options.getToken();
    const headers: Record<string, string> = { accept: "application/json" };
    if (token !== null) {
      headers.authorization = `Bearer ${token}`;
    }
    const response = await send(`${options.baseUrl}${path}`, {
      method,
      headers,
      cache: "no-store",
      redirect: "error",
    });
    if (!response.ok) {
      throw new ApiError(response.status, await requestIdOf(response));
    }
    return response;
  }

  async function json<T>(
    method: "GET" | "POST",
    path: string,
    schema: { parse(value: unknown): T },
  ): Promise<T> {
    const response = await request(method, path);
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
  };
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
