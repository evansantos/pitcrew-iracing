import { describe, expect, it } from "vitest";
import {
  apiFramePageSchema,
  apiLiveTicketSchema,
  apiMeSchema,
  apiSessionListSchema,
  apiShareLiveTicketSchema,
} from "./api.js";

const ID = "6f1c2a8e-3b4d-4e5f-8a9b-0c1d2e3f4a5b";

describe("API response schemas", () => {
  it("accept the server's shapes", () => {
    expect(
      apiMeSchema.parse({
        id: ID,
        locale: "pt-BR",
        units: null,
        createdAt: "2026-12-06T00:00:00.000Z",
      }).locale,
    ).toBe("pt-BR");
    expect(
      apiSessionListSchema.parse({
        sessions: [
          {
            id: ID,
            relayDeviceId: null,
            trackName: "Spa",
            carName: "GT3",
            sessionType: "race",
            startedAt: "2026-12-06T00:00:00.000Z",
            endedAt: null,
            hasRecording: true,
            createdAt: "2026-12-06T00:00:00.000Z",
          },
        ],
      }).sessions,
    ).toHaveLength(1);
  });

  it("refuse an unknown locale", () => {
    expect(
      apiMeSchema.safeParse({
        id: ID,
        locale: "fr",
        units: null,
        createdAt: "2026-12-06T00:00:00.000Z",
      }).success,
    ).toBe(false);
  });

  it("read live tickets for owners and spectators", () => {
    const ticket = { ticket: "plt_abc", expiresAt: "2026-12-10T00:00:30.000Z" };
    expect(apiLiveTicketSchema.parse(ticket).ticket).toBe("plt_abc");
    expect(apiShareLiveTicketSchema.safeParse(ticket).success).toBe(false);
    expect(
      apiShareLiveTicketSchema.parse({
        ...ticket,
        shareExpiresAt: "2026-12-10T04:00:00.000Z",
      }).shareExpiresAt,
    ).toBe("2026-12-10T04:00:00.000Z");
  });

  it("read a frames page and its cursor", () => {
    const page = apiFramePageSchema.parse({
      frames: [{ type: "relay.raw_frame" }, { type: "session.info" }],
      nextCursor: "0:500",
    });
    expect(page.frames).toHaveLength(2);
    expect(page.nextCursor).toBe("0:500");
    expect(
      apiFramePageSchema.parse({ frames: [], nextCursor: null }).nextCursor,
    ).toBeNull();
    expect(
      apiFramePageSchema.safeParse({ frames: [], nextCursor: "" }).success,
    ).toBe(false);
    expect(apiFramePageSchema.safeParse({ frames: [] }).success).toBe(false);
  });
});
