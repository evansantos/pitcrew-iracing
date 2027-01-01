import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseWireMessage } from "./wire.js";

const { relayRawFrame } = JSON.parse(
  readFileSync(new URL("../fixtures/canonical.json", import.meta.url), "utf8"),
) as { relayRawFrame: { payload: Record<string, unknown> } };

function pathsOf(input: unknown) {
  const parsed = parseWireMessage(input);
  if (parsed.ok || parsed.code !== "invalid_message") {
    throw new Error("expected an invalid message");
  }
  return parsed.paths;
}

describe("parseWireMessage failing paths", () => {
  it("names a wrong field, an unknown field and a missing one", () => {
    const { Lap: _, ...payload } = relayRawFrame.payload;
    const paths = pathsOf({
      ...relayRawFrame,
      sentAt: "yesterday",
      payload: { ...payload, FuelLevel: "half", NewSdkVar: 1 },
    });
    expect(paths?.toSorted()).toEqual([
      "payload.(unknown field)",
      "payload.FuelLevel",
      "payload.Lap",
      "sentAt",
    ]);
  });

  it("names the type when it is unknown", () => {
    expect(pathsOf({ version: 1, type: "nope" })).toEqual(["type"]);
  });

  it("never repeats the name of a field it does not know", () => {
    const paths = pathsOf({
      ...relayRawFrame,
      "Ada Lovelace": 1,
      payload: { ...relayRawFrame.payload, "ada@example.com": 1, b: 2 },
    });
    expect(paths?.toSorted()).toEqual([
      "(unknown field)",
      "payload.(unknown field)",
    ]);
  });

  it("stays short whatever the sender puts in", () => {
    const names = Object.keys(relayRawFrame.payload);
    expect(names.length).toBeGreaterThan(8);
    const paths = pathsOf({
      ...relayRawFrame,
      payload: Object.fromEntries(names.map((name) => [name, {}])),
    });
    expect(paths).toHaveLength(8);
    expect(paths?.every((path) => path.length <= 60)).toBe(true);
  });
});
