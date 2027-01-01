/**
 * PitCrew wire protocol v1.
 *
 * Full versioned snapshots only. No MessagePack and no delta encoding.
 * `streamId` plus `seq` identify order on one stream. A missed sequence does
 * not leave stale fields, because every payload is complete. A future delta
 * encoding must send a full snapshot after reconnect or a sequence gap.
 *
 * The server accepts the current version and the previous one. Older versions
 * receive `upgrade_required`. Core values are SI. Other drivers' display names
 * are null unless `consent` is true. Member ids are not on the wire.
 */

export type {
  ApiErrorBody,
  ApiFramePage,
  ApiLap,
  ApiLiveTicket,
  ApiMe,
  ApiPairingCode,
  ApiRelayDevice,
  ApiSession,
  ApiShareLink,
  ApiShareLinkCreated,
  ApiShareLiveTicket,
} from "./api.js";
export {
  apiErrorSchema,
  apiFramePageSchema,
  apiLapListSchema,
  apiLapSchema,
  apiLiveTicketSchema,
  apiMeSchema,
  apiPairingCodeSchema,
  apiRelayDeviceListSchema,
  apiRelayDeviceSchema,
  apiSessionListSchema,
  apiSessionSchema,
  apiShareLinkCreatedSchema,
  apiShareLinkListSchema,
  apiShareLinkSchema,
  apiShareLiveTicketSchema,
  MAX_NEIGHBOUR_FRAMES,
} from "./api.js";
export type { CarIdxArrays } from "./car-idx.js";
export { carIdxLengthMismatch } from "./car-idx.js";
export type { ProtocolErrorMessage } from "./error.js";
export {
  protocolErrorMessageSchema,
  protocolErrorPayloadSchema,
} from "./error.js";
export type {
  IncidentEventMessage,
  LapEventMessage,
  PitEventMessage,
} from "./events.js";
export {
  incidentEventMessageSchema,
  lapEventMessageSchema,
  pitEventMessageSchema,
} from "./events.js";
export { protocolJsonSchemas } from "./json-schema.js";
export type { RawSdkFrame, RelayRawFrameMessage } from "./raw-frame.js";
export { rawSdkSchema, relayRawFrameMessageSchema } from "./raw-frame.js";
export type { SessionInfoMessage, SessionInfoPayload } from "./session-info.js";
export {
  sessionInfoMessageSchema,
  sessionInfoPayloadSchema,
} from "./session-info.js";
export type {
  DomainSnapshotMessage,
  DomainSnapshotPayload,
  SessionFlag,
} from "./snapshot.js";
export {
  domainSnapshotMessageSchema,
  domainSnapshotPayloadSchema,
  SESSION_FLAGS,
} from "./snapshot.js";
export type { StrategyMessage, StrategyPayload } from "./strategy.js";
export { strategyMessageSchema, strategyPayloadSchema } from "./strategy.js";
export type {
  TrackOutlineMessage,
  TrackOutlinePayload,
} from "./track-outline.js";
export {
  trackOutlineMessageSchema,
  trackOutlinePayloadSchema,
  trackOutlinePointsSchema,
} from "./track-outline.js";
export type { RejectedVersionDecision, VersionDecision } from "./version.js";
export {
  acceptedProtocolVersions,
  CURRENT_PROTOCOL_VERSION,
  inspectProtocolVersion,
} from "./version.js";
export type {
  SessionViewersMessage,
  SessionViewersPayload,
} from "./viewers.js";
export {
  sessionViewersMessageSchema,
  sessionViewersPayloadSchema,
} from "./viewers.js";
export type { ParseWireMessageResult, WireMessage } from "./wire.js";
export { parseWireMessage, wireMessageSchema } from "./wire.js";
