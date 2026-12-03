export const CURRENT_PROTOCOL_VERSION = 1 as const;

export type ProtocolVersion = number;

export interface AcceptedVersionDecision {
  ok: true;
  version: number;
}

export interface RejectedVersionDecision {
  ok: false;
  code: "upgrade_required" | "unsupported_version";
  message: string;
  rejectedVersion: number | null;
  currentVersion: number;
  acceptedVersions: readonly number[];
}

export type VersionDecision = AcceptedVersionDecision | RejectedVersionDecision;

/**
 * The server accepts the current version and, once one exists, the previous
 * version. Older versions get an upgrade error. There is no handshake.
 */
export function acceptedProtocolVersions(
  current: number = CURRENT_PROTOCOL_VERSION,
): number[] {
  if (!Number.isInteger(current) || current < 1) {
    throw new Error("current protocol version must be an integer >= 1");
  }
  return current === 1 ? [current] : [current, current - 1];
}

export function inspectProtocolVersion(
  version: unknown,
  current: number = CURRENT_PROTOCOL_VERSION,
): VersionDecision {
  const acceptedVersions = acceptedProtocolVersions(current);
  const rejectedVersion = typeof version === "number" ? version : null;

  if (typeof version !== "number" || !Number.isInteger(version)) {
    return {
      ok: false,
      code: "upgrade_required",
      message:
        "Protocol version is missing or not an integer. Upgrade the relay.",
      rejectedVersion,
      currentVersion: current,
      acceptedVersions,
    };
  }

  if (acceptedVersions.includes(version)) {
    return { ok: true, version };
  }

  if (version > current) {
    return {
      ok: false,
      code: "unsupported_version",
      message: `Protocol version ${version} is newer than this server (${current}).`,
      rejectedVersion: version,
      currentVersion: current,
      acceptedVersions,
    };
  }

  return {
    ok: false,
    code: "upgrade_required",
    message: `Protocol version ${version} is no longer accepted. Upgrade the relay.`,
    rejectedVersion: version,
    currentVersion: current,
    acceptedVersions,
  };
}
