import * as z from "zod";
import { withEnvelope } from "./envelope.js";

const carIndex = z.array(z.number()).max(64);

/**
 * Relay to server. iRacing SDK variable names, as sampled. No driver names
 * and no member ids. Every message is a full frame, not a delta.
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
    PlayerCarPosition: z.number().int().positive(),
    PlayerCarClassPosition: z.number().int().positive(),
    PlayerCarMyIncidentCount: z.number().int().nonnegative(),
    CarIdxLapDistPct: z.array(z.number().min(0).max(1)).max(64),
    CarIdxPosition: z.array(z.number().int()).max(64),
    CarIdxOnPitRoad: z.array(z.boolean()).max(64),
    CarIdxLastLapTime: carIndex.max(64),
    OilTemp: z
      .number()
      .nullable()
      .describe("Degrees Celsius, or null when the car does not report it."),
    PlayerCarTowTime: z
      .number()
      .nonnegative()
      .optional()
      .describe("Seconds. Omit when the car is not waiting on a tow."),
  })
  .refine(
    (sdk) => {
      const count = sdk.CarIdxLapDistPct.length;
      return (
        sdk.CarIdxPosition.length === count &&
        sdk.CarIdxOnPitRoad.length === count &&
        sdk.CarIdxLastLapTime.length === count
      );
    },
    { message: "CarIdx arrays must be the same length" },
  );

export const relayRawFrameMessageSchema = withEnvelope(
  "relay.raw_frame",
  rawSdkSchema,
);

export type RawSdkFrame = z.infer<typeof rawSdkSchema>;
export type RelayRawFrameMessage = z.infer<typeof relayRawFrameMessageSchema>;
