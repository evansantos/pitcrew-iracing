import { type CarIdxArrays, carIdxLengthMismatch } from "@pitcrew/protocol";

/**
 * Server ingest check for one raw frame.
 * EVA-14 calls this before the frame is routed to a session.
 */
export function assertCarIdxArraysAligned(frame: CarIdxArrays): void {
  const mismatch = carIdxLengthMismatch(frame);
  if (mismatch !== null) {
    throw new Error(mismatch);
  }
}
