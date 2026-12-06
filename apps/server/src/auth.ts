import {
  createRemoteJWKSet,
  errors,
  type JWTVerifyGetKey,
  jwtVerify,
} from "jose";
import type { AuthConfig } from "./config.js";

/** Seconds of clock skew allowed on `exp`, `nbf` and `iat`. */
export const CLOCK_TOLERANCE_SECONDS = 5;

const MAX_SUBJECT_LENGTH = 255;

export interface VerifiedIdentity {
  /** Clerk user ID (`sub`). Stored only in `users.clerk_subject`. */
  subject: string;
}

export interface AuthVerifier {
  /**
   * Resolves the identity for a valid token. Throws {@link InvalidTokenError}
   * for a token we refuse, and any other error when the keys could not be
   * fetched.
   */
  verify(token: string): Promise<VerifiedIdentity>;
}

export class InvalidTokenError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "InvalidTokenError";
  }
}

/**
 * Verifies a Clerk session token: RS256 only, exact issuer, `azp` in the
 * allowlist, and a non-empty `sub`.
 */
export function createJwtVerifier(options: {
  issuer: string;
  authorizedParties: readonly string[];
  keys: JWTVerifyGetKey;
}): AuthVerifier {
  return {
    async verify(token) {
      let payload: Awaited<ReturnType<typeof jwtVerify>>["payload"];
      try {
        ({ payload } = await jwtVerify(token, options.keys, {
          issuer: options.issuer,
          algorithms: ["RS256"],
          clockTolerance: CLOCK_TOLERANCE_SECONDS,
          requiredClaims: ["sub", "exp", "iat"],
        }));
      } catch (error) {
        if (isRefusedToken(error)) {
          throw new InvalidTokenError("token refused", { cause: error });
        }
        throw error;
      }
      const azp = payload.azp;
      if (typeof azp !== "string" || !options.authorizedParties.includes(azp)) {
        throw new InvalidTokenError("token azp is not allowed");
      }
      const subject = payload.sub;
      if (
        typeof subject !== "string" ||
        subject.length === 0 ||
        subject.length > MAX_SUBJECT_LENGTH
      ) {
        throw new InvalidTokenError("token sub is invalid");
      }
      return { subject };
    },
  };
}

export function createClerkVerifier(config: AuthConfig): AuthVerifier {
  return createJwtVerifier({
    issuer: config.issuer,
    authorizedParties: config.authorizedParties,
    keys: createRemoteJWKSet(new URL(config.jwksUrl)),
  });
}

/** Used when sign-in is not configured outside production. Every token is refused. */
export const refuseAllVerifier: AuthVerifier = {
  async verify() {
    throw new InvalidTokenError("sign-in is not configured");
  },
};

const REFUSED_TOKEN_ERRORS = [
  errors.JWTClaimValidationFailed,
  errors.JWTExpired,
  errors.JWTInvalid,
  errors.JWSInvalid,
  errors.JWSSignatureVerificationFailed,
  errors.JOSEAlgNotAllowed,
  errors.JOSENotSupported,
  errors.JWKSNoMatchingKey,
  errors.JWKSMultipleMatchingKeys,
];

/**
 * The token itself is bad. A JWKS fetch that fails, times out or returns
 * something unusable is our problem, not the caller's, so it is not listed.
 */
function isRefusedToken(error: unknown): boolean {
  return REFUSED_TOKEN_ERRORS.some((type) => error instanceof type);
}

/** The token from `Authorization: Bearer <token>`, or null. */
export function bearerToken(header: string | undefined): string | null {
  if (header === undefined) {
    return null;
  }
  const match = /^Bearer ([A-Za-z0-9._~+/-]+=*)$/.exec(header);
  return match?.[1] ?? null;
}
