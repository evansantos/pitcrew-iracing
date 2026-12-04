import { describe, expect, it } from "vitest";
import { acceptedProtocolVersions, inspectProtocolVersion } from "./version.js";

describe("protocol versions", () => {
  it("accepts only v1 while that is the current version", () => {
    expect(acceptedProtocolVersions(1)).toEqual([1]);
    expect(inspectProtocolVersion(1)).toEqual({ ok: true, version: 1 });
  });

  it("accepts the current and previous versions once a previous version exists", () => {
    expect(acceptedProtocolVersions(2)).toEqual([2, 1]);
    expect(inspectProtocolVersion(2, 2)).toMatchObject({
      ok: true,
      version: 2,
    });
    expect(inspectProtocolVersion(1, 2)).toMatchObject({
      ok: true,
      version: 1,
    });
  });

  it("rejects older versions with an upgrade message", () => {
    expect(inspectProtocolVersion(0)).toMatchObject({
      ok: false,
      code: "upgrade_required",
      rejectedVersion: 0,
      acceptedVersions: [1],
      message: "Protocol version 0 is no longer accepted. Upgrade the relay.",
    });
    expect(inspectProtocolVersion(0, 2)).toMatchObject({
      ok: false,
      code: "upgrade_required",
      acceptedVersions: [2, 1],
    });
  });

  it("rejects a newer version than the server", () => {
    expect(inspectProtocolVersion(2)).toMatchObject({
      ok: false,
      code: "unsupported_version",
      rejectedVersion: 2,
    });
  });

  it("rejects a missing version", () => {
    expect(inspectProtocolVersion(undefined)).toMatchObject({
      ok: false,
      code: "upgrade_required",
      rejectedVersion: null,
    });
  });
});
