import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { SessionInfoMessage } from "./session-info.js";
import { parseWireMessage } from "./wire.js";

const canonical = JSON.parse(
  readFileSync(new URL("../fixtures/canonical.json", import.meta.url), "utf8"),
) as { sessionInfo: SessionInfoMessage };

function withPayload(change: (message: SessionInfoMessage) => void) {
  const message = structuredClone(canonical.sessionInfo);
  change(message);
  return parseWireMessage(message);
}

describe("session.info with fields iRacing leaves blank", () => {
  it("accepts a track with an unnamed layout", () => {
    const parsed = withPayload((message) => {
      message.payload.track.configName = "";
    });
    expect(parsed.ok).toBe(true);
  });

  it("accepts blank car classes and numbers", () => {
    const parsed = withPayload((message) => {
      message.payload.player.carClass = "";
      message.payload.player.carNumber = "";
      for (const driver of message.payload.drivers) {
        driver.carClass = "";
        driver.carNumber = "";
        driver.carScreenName = "";
      }
    });
    expect(parsed.ok).toBe(true);
  });

  it("still refuses a missing field and an unnamed track", () => {
    expect(
      withPayload((message) => {
        message.payload.track.name = "";
      }).ok,
    ).toBe(false);
    expect(
      withPayload((message) => {
        Reflect.deleteProperty(message.payload.track, "configName");
      }).ok,
    ).toBe(false);
  });
});
