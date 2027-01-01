import * as z from "zod";
import { carIdxLengthMismatch } from "./car-idx.js";
import { withEnvelope } from "./envelope.js";

const treadRemaining = z
  .number()
  .min(0)
  .max(1)
  .describe("Tread remaining. 1 is new.");
const carcassCelsius = z
  .number()
  .describe("Carcass temperature, degrees Celsius.");

/**
 * Relay to server. iRacing SDK names, as sampled, including empty-slot
 * sentinels. No driver names and no member ids. Every message is a full frame.
 * CarIdx array length is checked on the server ingest path; JSON Schema cannot
 * express that rule.
 */
export const rawSdkSchema = z
  .strictObject({
    SessionTime: z
      .number()
      .nonnegative()
      .describe("Seconds since session start."),
    SessionTick: z.number().int().nonnegative(),
    SessionNum: z.number().int().nonnegative(),
    SessionState: z.number().int(),
    SessionFlags: z.number().int(),
    SessionTimeRemain: z
      .number()
      .describe("Seconds left in the session. -1 before the clock starts."),
    SessionLapsRemainEx: z
      .number()
      .int()
      .describe("Laps left. 32767 means the session is not lap-limited."),
    Speed: z.number().nonnegative().describe("Meters per second."),
    RPM: z.number().nonnegative(),
    Gear: z
      .number()
      .int()
      .describe("iRacing gear: -1 reverse, 0 neutral, 1+ forward."),
    Throttle: z.number().min(0).max(1),
    Brake: z.number().min(0).max(1),
    Clutch: z.number().min(0).max(1),
    SteeringWheelAngle: z.number().describe("Radians."),
    YawNorth: z
      .number()
      .optional()
      .describe(
        "Radians. Heading of the player's car from north. Optional until the relay sends it; with VelocityX and VelocityY it draws the track map.",
      ),
    VelocityX: z
      .number()
      .optional()
      .describe(
        "Meters per second along the player's car. Optional until the relay sends it.",
      ),
    VelocityY: z
      .number()
      .optional()
      .describe(
        "Meters per second across the player's car. Optional until the relay sends it.",
      ),
    Lap: z.number().int().nonnegative(),
    LapDistPct: z.number().min(0).max(1),
    LapCurrentLapTime: z
      .number()
      .describe("Seconds. Negative when iRacing has no time yet."),
    LapLastLapTime: z.number(),
    LapBestLapTime: z.number(),
    FuelLevel: z.number().nonnegative().describe("Liters."),
    FuelLevelPct: z.number().min(0).max(1),
    TrackTemp: z.number().describe("Degrees Celsius."),
    AirTemp: z.number().describe("Degrees Celsius."),
    PlayerCarPosition: z
      .number()
      .int()
      .nonnegative()
      .describe("0 before the car is classified."),
    PlayerCarClassPosition: z
      .number()
      .int()
      .nonnegative()
      .describe("0 before the car is classified."),
    PlayerCarMyIncidentCount: z.number().int().nonnegative(),
    PlayerCarInPitStall: z
      .boolean()
      .describe("True when the car is in its pit box."),
    PlayerTrackSurface: z
      .number()
      .int()
      .optional()
      .describe(
        "irsdk_TrkLoc: -1 not in world, 0 off track, 1 in pit stall, 2 approaching pits, 3 on track. Optional until the relay sends it.",
      ),
    OnPitRoad: z
      .boolean()
      .optional()
      .describe("Player car on pit road. Optional until the relay sends it."),
    FuelUsePerHour: z
      .number()
      .nonnegative()
      .optional()
      .describe(
        "Kilograms per hour, not liters. Optional until the relay sends it.",
      ),
    PlayerCarTowTime: z
      .number()
      .nonnegative()
      .optional()
      .describe("Seconds. Omit when the car is not being towed."),
    PitRepairLeft: z
      .number()
      .nonnegative()
      .describe("Seconds of mandatory repair remaining."),
    PitOptRepairLeft: z
      .number()
      .nonnegative()
      .describe("Seconds of optional repair remaining."),
    CarIdxLapDistPct: z
      .array(z.number().min(-1).max(1))
      .max(64)
      .describe("-1 is an empty car slot."),
    CarIdxPosition: z
      .array(z.number().int().nonnegative())
      .max(64)
      .describe("0 means not classified yet."),
    CarIdxOnPitRoad: z.array(z.boolean()).max(64),
    CarIdxLastLapTime: z.array(z.number()).max(64),
    CarIdxLapCompleted: z
      .array(z.number().int().min(-1))
      .max(64)
      .optional()
      .describe(
        "Laps completed per car slot, iRacing CarIdxLapCompleted. -1 for an empty slot. Optional until the relay sends it.",
      ),
    OilTemp: z
      .number()
      .nullable()
      .describe("Degrees Celsius, or null when the car does not report it."),
    LFtempCL: carcassCelsius,
    LFtempCM: carcassCelsius,
    LFtempCR: carcassCelsius,
    RFtempCL: carcassCelsius,
    RFtempCM: carcassCelsius,
    RFtempCR: carcassCelsius,
    LRtempCL: carcassCelsius,
    LRtempCM: carcassCelsius,
    LRtempCR: carcassCelsius,
    RRtempCL: carcassCelsius,
    RRtempCM: carcassCelsius,
    RRtempCR: carcassCelsius,
    LFwearL: treadRemaining,
    LFwearM: treadRemaining,
    LFwearR: treadRemaining,
    RFwearL: treadRemaining,
    RFwearM: treadRemaining,
    RFwearR: treadRemaining,
    LRwearL: treadRemaining,
    LRwearM: treadRemaining,
    LRwearR: treadRemaining,
    RRwearL: treadRemaining,
    RRwearM: treadRemaining,
    RRwearR: treadRemaining,
  })
  .refine((sdk) => carIdxLengthMismatch(sdk) === null, {
    message: "CarIdx arrays must be the same length",
  });

export const relayRawFrameMessageSchema = withEnvelope(
  "relay.raw_frame",
  rawSdkSchema,
);

export type RawSdkFrame = z.infer<typeof rawSdkSchema>;
export type RelayRawFrameMessage = z.infer<typeof relayRawFrameMessageSchema>;
