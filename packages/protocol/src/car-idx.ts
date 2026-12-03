export interface CarIdxArrays {
  CarIdxLapDistPct: readonly unknown[];
  CarIdxPosition: readonly unknown[];
  CarIdxOnPitRoad: readonly unknown[];
  CarIdxLastLapTime: readonly unknown[];
}

/**
 * JSON Schema cannot say these parallel arrays have the same length.
 * The ingest path calls this before a frame is routed.
 */
export function carIdxLengthMismatch(frame: CarIdxArrays): string | null {
  const lengths = {
    CarIdxLapDistPct: frame.CarIdxLapDistPct.length,
    CarIdxPosition: frame.CarIdxPosition.length,
    CarIdxOnPitRoad: frame.CarIdxOnPitRoad.length,
    CarIdxLastLapTime: frame.CarIdxLastLapTime.length,
  };
  const values = Object.values(lengths);
  const expected = values[0];
  if (values.every((length) => length === expected)) {
    return null;
  }
  return `CarIdx arrays must be the same length: ${JSON.stringify(lengths)}`;
}
