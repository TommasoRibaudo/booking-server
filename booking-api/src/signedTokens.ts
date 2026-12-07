/**
 * signedTokens.ts
 *
 * HMAC-signed, self-contained tokens for flows that have no session:
 *
 *   deposit_access  — lets a guest attach a receipt to the booking they just
 *                     created, before it is confirmed and before they can log
 *                     into the portal.
 *   deposit_confirm — the one-click link emailed to staff to confirm a deposit
 *                     booking once the transfer lands.
 *   deposit_reject  — the same, to release the hold instead.
 *
 * Same envelope as portalSessions.ts (`header.payload.signature`, base64url,
 * HMAC-SHA256, timing-safe compare) but a distinct `typ` in the header, which is
 * compared verbatim during verification. That means a portal session token can
 * never be replayed against a staff route, or vice versa, even before the
 * signature is considered.
 *
 * The signing key is DERIVED from portalSessionSecret rather than being a new
 * secret. Adding a field to BookingProviderSecrets would put it in
 * REQUIRED_FIELDS, and any environment whose Secrets Manager entry lagged the
 * deploy would 503 the entire API. Derivation gives key separation with no
 * rotation choreography.
 */

import { createHmac, randomUUID, timingSafeEqual } from "crypto";
import { ApiError } from "./http/errors";
import { defaultClient } from "./clients";
import type { ClientTokenScheme } from "./clients/types";

export type SignedTokenPurpose = "deposit_access" | "deposit_confirm" | "deposit_reject";

type SignedTokenScheme = Pick<ClientTokenScheme, "signedType" | "signedKeyLabel">;

/** `typ` is per client (Kalawala: "KWL-signed"); see ClientTokenScheme. */
function signedHeader(tokens: SignedTokenScheme): string {
  return b64url(JSON.stringify({ alg: "HS256", typ: tokens.signedType }));
}

export interface SignedTokenPayload {
  /** Booking session id the token acts on. */
  sub: string;
  /** Reservation public id, shown to staff and used as a second binding. */
  rid: string;
  /** What the holder is allowed to do. */
  act: SignedTokenPurpose;
  /** Unique token id, recorded when a confirm token is spent. */
  jti: string;
  iat: number;
  exp: number;
}

/**
 * The key label is a domain separation string (Kalawala: "kwl-signed-token-v1").
 * Changing it invalidates every outstanding token.
 */
export function deriveSigningKey(
  portalSessionSecret: string,
  tokens: SignedTokenScheme = defaultClient.tokens
): string {
  return createHmac("sha256", portalSessionSecret).update(tokens.signedKeyLabel).digest("base64url");
}

export function issueSignedToken(
  input: {
    bookingSessionId: string;
    reservationPublicId: string;
    purpose: SignedTokenPurpose;
    ttlSeconds: number;
  },
  portalSessionSecret: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
  tokens: SignedTokenScheme = defaultClient.tokens
): string {
  const payload: SignedTokenPayload = {
    sub: input.bookingSessionId,
    rid: input.reservationPublicId,
    act: input.purpose,
    jti: randomUUID(),
    iat: nowSeconds,
    exp: nowSeconds + input.ttlSeconds,
  };

  const payloadB64 = b64url(JSON.stringify(payload));
  const signingInput = `${signedHeader(tokens)}.${payloadB64}`;
  const signature = hmacSha256(signingInput, deriveSigningKey(portalSessionSecret, tokens));

  return `${signingInput}.${signature}`;
}

/**
 * Verifies a token and asserts it was issued for one of `allowedPurposes`.
 * Throws 401 on any tampering, expiry, or purpose mismatch.
 */
export function verifySignedToken(
  token: string,
  portalSessionSecret: string,
  allowedPurposes: readonly SignedTokenPurpose[],
  nowSeconds: number = Math.floor(Date.now() / 1000),
  tokens: SignedTokenScheme = defaultClient.tokens
): SignedTokenPayload {
  const parts = token.split(".");
  if (parts.length !== 3) {
    throw invalidToken();
  }

  const [headerB64, payloadB64, providedSignature] = parts;

  // Rejects tokens from the portal-session family before any signature work.
  if (headerB64 !== signedHeader(tokens)) {
    throw invalidToken();
  }

  const expected = hmacSha256(`${headerB64}.${payloadB64}`, deriveSigningKey(portalSessionSecret, tokens));
  const expectedBuf = Buffer.from(expected, "utf8");
  const providedBuf = Buffer.from(providedSignature ?? "", "utf8");
  if (expectedBuf.length !== providedBuf.length || !timingSafeEqual(expectedBuf, providedBuf)) {
    throw invalidToken();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(b64urlDecode(payloadB64 as string));
  } catch {
    throw invalidToken();
  }

  if (!isSignedTokenPayload(parsed)) {
    throw invalidToken();
  }

  if (!allowedPurposes.includes(parsed.act)) {
    throw invalidToken();
  }

  if (nowSeconds >= parsed.exp) {
    throw new ApiError(401, "token_expired", "This link has expired.");
  }

  return parsed;
}

/** Extracts a bearer token from an Authorization header value. */
export function extractBearerToken(headerValue: string | undefined): string | undefined {
  if (!headerValue) {
    return undefined;
  }
  const match = /^Bearer\s+(.+)$/i.exec(headerValue.trim());
  return match?.[1]?.trim() || undefined;
}

function isSignedTokenPayload(value: unknown): value is SignedTokenPayload {
  if (!value || typeof value !== "object") {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.sub === "string" &&
    typeof candidate.rid === "string" &&
    (candidate.act === "deposit_access" ||
      candidate.act === "deposit_confirm" ||
      candidate.act === "deposit_reject") &&
    typeof candidate.jti === "string" &&
    typeof candidate.iat === "number" &&
    typeof candidate.exp === "number"
  );
}

function invalidToken(): ApiError {
  return new ApiError(401, "invalid_token", "This link is not valid.");
}

function hmacSha256(input: string, secret: string): string {
  return createHmac("sha256", secret).update(input).digest("base64url");
}

function b64url(input: string): string {
  return Buffer.from(input, "utf8").toString("base64url");
}

function b64urlDecode(input: string): string {
  return Buffer.from(input, "base64url").toString("utf8");
}
