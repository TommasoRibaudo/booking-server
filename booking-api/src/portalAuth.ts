/**
 * Portal authentication handler — POST /api/portal/login
 *
 * Verifies the guest's reservation ID + password, then issues a signed
 * portal session token (see portalSessions.ts).
 *
 * Password verification uses the scrypt hash stored on the booking_session
 * record (set during hold creation in holds.ts).
 *
 * Security properties:
 * - Timing-safe password comparison (scrypt verify + timingSafeEqual on derived keys)
 * - Constant-time response on unknown reservation IDs (dummy hash comparison)
 * - Rate limiting enforced at the route level (portalLogin policy: 10/5min per IP)
 * - Per-reservation throttle counted in the database (8 failures / 15 min)
 * - Security events recorded for failed and successful logins
 */

import { randomUUID, scrypt as scryptCallback, ScryptOptions, timingSafeEqual } from "crypto";
import { BookingLanguage, BookingSessionRepository } from "./bookingSessions";
import { clientFor } from "./clients";
import { ApiError } from "./http/errors";
import { getHeader } from "./http/request";
import { jsonResponse } from "./http/response";
import { issuePortalSessionToken, PORTAL_SESSION_TTL_SECONDS } from "./portalSessions";
import { ApiResponse, BookingApiConfig, RouteRequest } from "./types";

// Must match the parameters used in holds.ts hashPortalPassword()
const SCRYPT_PARAMS: ScryptOptions = { N: 16384, r: 8, p: 1 };
const SCRYPT_VERSION_TAG = "scryptN16384r8p1";
const SCRYPT_SALT_HEX_LENGTH = 32; // 16 bytes → 32 hex chars (UUID without dashes)
const SCRYPT_KEY_LENGTH = 64;

/**
 * A dummy hash used when the reservation is not found, to prevent timing-based
 * enumeration of valid reservation IDs.
 */
/**
 * Per-reservation throttle, on top of the per-IP rate limit. The per-IP limit
 * is kept in each Lambda instance's memory and an attacker can rotate
 * addresses, so on its own it does not cap guesses against one reservation.
 * Counted in the database: after this many failures in the window, further
 * attempts on that reservation id are refused until the window moves on.
 */
const MAX_FAILED_LOGINS_PER_RESERVATION = 8;
const FAILED_LOGIN_WINDOW_SECONDS = 15 * 60;

const DUMMY_HASH = `${SCRYPT_VERSION_TAG}${"0".repeat(SCRYPT_SALT_HEX_LENGTH)}${Buffer.alloc(SCRYPT_KEY_LENGTH).toString("base64")}`;

export async function handlePortalLogin(
  body: { reservationPublicId: string; password: string; language: BookingLanguage },
  request: RouteRequest,
  config: BookingApiConfig
): Promise<ApiResponse> {
  const bookingSessions = requireBookingSessionRepository(config);
  const { portalSessionSecret } = await config.secrets.getSecrets();

  // Refused before any lookup or hash work, and the same way whether or not
  // the reservation exists, so the throttle reveals nothing about an id.
  if (config.portalSessions) {
    const recentFailures = await config.portalSessions.countRecentFailedLogins({
      reservationPublicId: body.reservationPublicId,
      windowSeconds: FAILED_LOGIN_WINDOW_SECONDS,
    });
    if (recentFailures >= MAX_FAILED_LOGINS_PER_RESERVATION) {
      request.observability.recordSecurityEvent({
        name: "portal_login_throttled",
        severity: "warn",
        route: "/api/portal/login",
        errorCode: "too_many_login_attempts",
      });
      request.responseHeaders["Retry-After"] = String(FAILED_LOGIN_WINDOW_SECONDS);
      throw new ApiError(429, "too_many_login_attempts", "Too many sign-in attempts. Please try again later.", {
        retryable: true,
      });
    }
  }

  // Look up by reservationPublicId — search all sessions
  const session = await findSessionByPublicId(bookingSessions, body.reservationPublicId);

  // Always run the hash comparison (even for unknown IDs) to prevent timing attacks
  const storedHash = session?.portalPasswordHash ?? DUMMY_HASH;
  const passwordMatches = await verifyPortalPassword(body.password, storedHash);

  // A guest who set no password at checkout has no portal access: refuse them
  // with the same uniform error, after the same hash work as everyone else.
  const hasPortalPassword = Boolean(session?.portalPasswordHash);

  if (!session || !hasPortalPassword || !passwordMatches) {
    request.observability.recordSecurityEvent({
      name: "portal_login_failed",
      severity: "warn",
      route: "/api/portal/login",
      errorCode: !session ? "reservation_not_found" : !hasPortalPassword ? "no_portal_password" : "password_mismatch",
      bookingSessionId: session?.id,
    });

    await recordLoginAttempt(config, request, {
      reservationPublicId: body.reservationPublicId,
      bookingSessionId: session?.id,
      success: false,
      failureReason: !session ? "reservation_not_found" : !hasPortalPassword ? "no_portal_password" : "password_mismatch",
    });

    // Uniform error — do not reveal whether the reservation ID exists
    throw new ApiError(401, "invalid_credentials", "Reservation ID or password is incorrect.");
  }

  // Only confirmed bookings can access the portal
  if (session.status !== "booking_confirmed") {
    request.observability.recordSecurityEvent({
      name: "portal_login_rejected_status",
      severity: "info",
      route: "/api/portal/login",
      bookingSessionId: session.id,
    });

    throw new ApiError(403, "booking_not_confirmed", "This reservation is not yet confirmed.");
  }

  // A correct password clears the failure count for this reservation.
  await recordLoginAttempt(config, request, {
    reservationPublicId: body.reservationPublicId,
    bookingSessionId: session.id,
    success: true,
  });

  const issuedAtSeconds = Math.floor(Date.now() / 1000);
  const token = issuePortalSessionToken(
    session.reservationPublicId,
    portalSessionSecret,
    issuedAtSeconds,
    clientFor(config).tokens
  );
  const issuedAt = new Date(issuedAtSeconds * 1000).toISOString();
  const expiresAt = new Date((issuedAtSeconds + PORTAL_SESSION_TTL_SECONDS) * 1000).toISOString();

  if (config.portalSessions) {
    await config.portalSessions.createSession({
      bookingSessionId: session.id,
      reservationPublicId: session.reservationPublicId,
      token,
      issuedAt,
      expiresAt,
      requestIp: request.clientIp,
      userAgent: request.userAgent,
    });
  } else if (portalSessionPersistenceRequired(config)) {
    throw new ApiError(503, "database_unavailable", "Portal session storage is not configured.", {
      retryable: true,
    });
  }

  request.observability.recordStateTransition({
    entityType: "portal_session",
    toState: "active",
    action: "portal.login",
    success: true,
    bookingSessionId: session.id,
    reservationPublicId: session.reservationPublicId,
  });

  request.observability.recordSecurityEvent({
    name: "portal_login_success",
    severity: "info",
    route: "/api/portal/login",
    bookingSessionId: session.id,
  });

  return jsonResponse(
    200,
    {
      token,
      reservationPublicId: session.reservationPublicId,
      expiresIn: PORTAL_SESSION_TTL_SECONDS,
    },
    request.responseHeaders
  );
}

// ── helpers ──────────────────────────────────────────────────────────────────

function requireBookingSessionRepository(config: BookingApiConfig): BookingSessionRepository {
  if (!config.bookingSessions) {
    throw new ApiError(503, "database_unavailable", "Booking session storage is not configured.", {
      retryable: true,
    });
  }
  return config.bookingSessions;
}

function portalSessionPersistenceRequired(config: BookingApiConfig): boolean {
  const environment = config.observability.environment.trim().toLowerCase();
  return environment === "prod" || environment === "production";
}

/** Never fails the login itself: a lost row only makes the throttle a little looser. */
async function recordLoginAttempt(
  config: BookingApiConfig,
  request: RouteRequest,
  attempt: { reservationPublicId: string; bookingSessionId?: string; success: boolean; failureReason?: string }
): Promise<void> {
  if (!config.portalSessions) {
    return;
  }
  try {
    await config.portalSessions.recordLoginAttempt({
      ...attempt,
      requestIp: request.clientIp,
      userAgent: request.userAgent,
    });
  } catch (error) {
    request.observability.logger.warn("portal_login_attempt_not_recorded", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function findSessionByPublicId(
  repo: BookingSessionRepository,
  reservationPublicId: string
) {
  return repo.getByReservationPublicId(reservationPublicId);
}

async function verifyPortalPassword(password: string, storedHash: string): Promise<boolean> {
  if (!storedHash.startsWith(SCRYPT_VERSION_TAG)) {
    return false;
  }

  const rest = storedHash.slice(SCRYPT_VERSION_TAG.length);
  const salt = rest.slice(0, SCRYPT_SALT_HEX_LENGTH);
  const expectedBase64 = rest.slice(SCRYPT_SALT_HEX_LENGTH);

  if (!salt || !expectedBase64) {
    return false;
  }

  let derived: Buffer;
  try {
    derived = await scryptDeriveKey(password, salt, SCRYPT_KEY_LENGTH, SCRYPT_PARAMS);
  } catch {
    return false;
  }

  const expected = Buffer.from(expectedBase64, "base64");
  if (derived.length !== expected.length) {
    return false;
  }

  return timingSafeEqual(derived, expected);
}

function scryptDeriveKey(
  password: string,
  salt: string,
  keylen: number,
  options: ScryptOptions
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(password, salt, keylen, options, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
}
