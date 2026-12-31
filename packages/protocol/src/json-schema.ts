import * as z from "zod";
import { protocolErrorMessageSchema } from "./error.js";
import {
  incidentEventMessageSchema,
  lapEventMessageSchema,
  pitEventMessageSchema,
} from "./events.js";
import { relayRawFrameMessageSchema } from "./raw-frame.js";
import { sessionInfoMessageSchema } from "./session-info.js";
import { domainSnapshotMessageSchema } from "./snapshot.js";
import { strategyMessageSchema } from "./strategy.js";
import { trackOutlineMessageSchema } from "./track-outline.js";
import { sessionViewersMessageSchema } from "./viewers.js";
import { wireMessageSchema } from "./wire.js";

export const protocolJsonSchemas = {
  wireMessage: z.toJSONSchema(wireMessageSchema),
  relayRawFrame: z.toJSONSchema(relayRawFrameMessageSchema),
  sessionInfo: z.toJSONSchema(sessionInfoMessageSchema),
  domainSnapshot: z.toJSONSchema(domainSnapshotMessageSchema),
  strategy: z.toJSONSchema(strategyMessageSchema),
  trackOutline: z.toJSONSchema(trackOutlineMessageSchema),
  pitEvent: z.toJSONSchema(pitEventMessageSchema),
  incidentEvent: z.toJSONSchema(incidentEventMessageSchema),
  lapEvent: z.toJSONSchema(lapEventMessageSchema),
  sessionViewers: z.toJSONSchema(sessionViewersMessageSchema),
  error: z.toJSONSchema(protocolErrorMessageSchema),
} as const;
