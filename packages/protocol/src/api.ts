import { APP_LOCALES, UNIT_SYSTEMS } from "@pitcrew/core";
import { z } from "zod";

/**
 * Response bodies of the signed-in REST API (`/api`). The web app parses every
 * response with these, so a server change that breaks a shape fails loudly in
 * the client instead of rendering undefined fields.
 */

export const apiMeSchema = z.object({
  id: z.uuid(),
  locale: z.enum(APP_LOCALES).nullable(),
  units: z.enum(UNIT_SYSTEMS).nullable(),
  createdAt: z.string(),
});
export type ApiMe = z.infer<typeof apiMeSchema>;

export const apiSessionSchema = z.object({
  id: z.uuid(),
  relayDeviceId: z.uuid().nullable(),
  trackName: z.string(),
  carName: z.string(),
  sessionType: z.string(),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
  hasRecording: z.boolean(),
  createdAt: z.string(),
});
export type ApiSession = z.infer<typeof apiSessionSchema>;

export const apiSessionListSchema = z.object({
  sessions: z.array(apiSessionSchema),
});

export const apiLapSchema = z.object({
  id: z.uuid(),
  lapNumber: z.number().int(),
  lapTimeSeconds: z.number(),
  fuelUsedLiters: z.number().nullable(),
  isValid: z.boolean(),
});
export type ApiLap = z.infer<typeof apiLapSchema>;

export const apiLapListSchema = z.object({ laps: z.array(apiLapSchema) });

export const apiRelayDeviceSchema = z.object({
  id: z.uuid(),
  label: z.string(),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
});
export type ApiRelayDevice = z.infer<typeof apiRelayDeviceSchema>;

export const apiRelayDeviceListSchema = z.object({
  devices: z.array(apiRelayDeviceSchema),
});

export const apiPairingCodeSchema = z.object({
  code: z.string(),
  expiresAt: z.string(),
});
export type ApiPairingCode = z.infer<typeof apiPairingCodeSchema>;

/**
 * A 30-second ticket for `GET /live?ticket=…`. Owners get one from
 * `POST /api/sessions/:id/live-ticket`.
 */
export const apiLiveTicketSchema = z.object({
  ticket: z.string().min(1),
  expiresAt: z.string(),
});
export type ApiLiveTicket = z.infer<typeof apiLiveTicketSchema>;

/** `POST /share/live-ticket` trades a share code for a spectator ticket. */
export const apiShareLiveTicketSchema = apiLiveTicketSchema.extend({
  shareExpiresAt: z.string(),
});
export type ApiShareLiveTicket = z.infer<typeof apiShareLiveTicketSchema>;

/** A share link as listed to its owner. The raw code is not included. */
export const apiShareLinkSchema = z.object({
  id: z.uuid(),
  sessionId: z.uuid(),
  expiresAt: z.string(),
  maxViewers: z.number().int(),
  createdAt: z.string(),
  revokedAt: z.string().nullable(),
  viewers: z.number().int(),
});
export type ApiShareLink = z.infer<typeof apiShareLinkSchema>;

export const apiShareLinkListSchema = z.object({
  links: z.array(apiShareLinkSchema),
});

/** Returned once from create. Only this response carries the code. */
export const apiShareLinkCreatedSchema = apiShareLinkSchema
  .omit({ viewers: true })
  .extend({ code: z.string().min(1) });
export type ApiShareLinkCreated = z.infer<typeof apiShareLinkCreatedSchema>;

/**
 * One page of `GET /api/sessions/:id/frames`: recorded wire messages in the
 * order they arrived, mostly `relay.raw_frame` plus the `session.info`
 * messages around them. Items stay unknown here so a new message type in a
 * recording does not break the page; readers check each item by its type.
 * Pass `nextCursor` back as `cursor` for the next page. Null on the last one.
 *
 * With `neighbourFrames=N` the page also holds the last N frames of lap
 * `fromLap - 1` and the first N of lap `toLap + 1`, and the read ends after
 * those N. N runs from 0 to `MAX_NEIGHBOUR_FRAMES`.
 */
export const apiFramePageSchema = z.object({
  frames: z.array(z.unknown()),
  nextCursor: z.string().min(1).nullable(),
});
export type ApiFramePage = z.infer<typeof apiFramePageSchema>;

/** Most `neighbourFrames` one frames request may ask for. */
export const MAX_NEIGHBOUR_FRAMES = 200;

/** Every error the API sends. `requestId` matches the `x-request-id` header. */
export const apiErrorSchema = z.object({
  /** `invalid_cursor`: the frames cursor was not one this server issued. */
  error: z.enum(["request_error", "internal_error", "invalid_cursor"]),
  requestId: z.string(),
});
export type ApiErrorBody = z.infer<typeof apiErrorSchema>;
