/**
 * depositHolds.ts — POST /api/deposit-holds
 *
 * Manual-deposit guests (bank transfer / SINPE) now get a real booking, not a
 * contact handoff: guest details, a portal password, and a Smoobu blocked-channel
 * reservation that takes the dates off sale while the transfer clears.
 *
 * The booking stays `hold_active` until staff confirm the money arrived via the
 * signed link in their notification email. If nobody confirms, the existing
 * hold-expiry worker releases it — deposit holds deliberately reuse the PayPal
 * lifecycle so that worker needs no changes.
 */

import { clientFor, defaultClient } from "./clients";
import type { ClientConfig } from "./clients/types";
import { apiBasePath } from "./clientConfig";
import { BookingSessionRecord } from "./bookingSessions";
import type { DepositBankInfo } from "./depositHandoff";
import { createEmailClient } from "./email";
import { buildBookingPageUrl } from "./frontendLinks";
import { ApiError } from "./http/errors";
import { CancellationPolicy, checkInInstantMs } from "./cancellationPolicy";
import { createSmoobuBackedHold } from "./holds";
import { BookingProperty } from "./propertyCatalog";
import { issueSignedToken } from "./signedTokens";
import { ApiResponse, BookingApiConfig, RouteRequest } from "./types";
import { HoldRequest } from "./validation";

const DEPOSIT_HOLD_IDEMPOTENCY_SCOPE = "booking.deposit_hold.create";

/**
 * How many deposit holds may wait for a transfer at once. A deposit hold needs
 * no payment and takes the dates off sale on every channel for up to
 * holdTtlHours, so without these one caller could block the whole calendar for
 * free. Sized from production (Sept to Dec 2026: at most 3 open at once for the
 * whole client, at most 2 from one guest), with room to grow. Override with
 * DEPOSIT_MAX_OPEN_HOLDS and DEPOSIT_MAX_OPEN_HOLDS_PER_EMAIL.
 */
export const DEFAULT_MAX_OPEN_DEPOSIT_HOLDS = 8;
export const DEFAULT_MAX_OPEN_DEPOSIT_HOLDS_PER_EMAIL = 3;

/** A deposit access token only needs to outlive the upload step. */
const DEPOSIT_ACCESS_TOKEN_TTL_SECONDS = 24 * 60 * 60;

export async function handleCreateDepositHold(
  holdRequest: HoldRequest,
  request: RouteRequest,
  config: BookingApiConfig
): Promise<ApiResponse> {
  const deposit = requireDepositConfig(config);

  return createSmoobuBackedHold(
    {
      paymentMethod: "manual_deposit",
      // Deposit bookings honour whichever rate the guest picked — flexible by
      // default, or the non-refundable rate (10% off via the #norefundallowed
      // re-quote) when selected. Previously the deposit path forced flexible, so
      // a guest who chose non-refundable and paid by SINPE silently lost the
      // discount they were shown (#307).
      ratePlan: holdRequest.nonRefundable ? "non_refundable" : "flexible",
      idempotencyScope: DEPOSIT_HOLD_IDEMPOTENCY_SCOPE,
      ttlMsFor: (session) =>
        depositHoldTtlMs(deposit.holdTtlHours, session.arrivalDate, Date.now(), clientFor(config).cancellation),
      noticePrefix: clientFor(config).smoobuNotices.depositHoldPrefix,
      noticeCaveat: "Awaiting bank transfer / SINPE. Not confirmed until staff verify the deposit.",
      allowNonRefundable: true,
      precheck: ({ holdRequest: requested, config: cfg, request: req }) =>
        assertDepositHoldCapacity(requested.guest.email, cfg, req),
      async finalize({ session, property, config: cfg, request: req }) {
        const { portalSessionSecret } = await cfg.secrets.getSecrets();

        // Scoped to this booking session, so the guest can attach a receipt
        // before the booking is confirmed and portal login becomes available.
        const depositAccessToken = issueSignedToken(
          {
            bookingSessionId: session.id,
            reservationPublicId: session.reservationPublicId,
            purpose: "deposit_access",
            ttlSeconds: DEPOSIT_ACCESS_TOKEN_TTL_SECONDS,
          },
          portalSessionSecret,
          undefined,
          clientFor(cfg).tokens
        );

        const bankInfo = clientFor(config).deposit.bankInfoFor(property);

        await sendDepositNotifications({
          session,
          property,
          bankInfo,
          depositAccessToken,
          config: cfg,
          request: req,
          portalSessionSecret,
        });

        return {
          payment: { method: "manual_deposit", status: "pending" },
          bankInfo,
          depositAccessToken,
          depositAccessTokenExpiresInSeconds: DEPOSIT_ACCESS_TOKEN_TTL_SECONDS,
          nextAction: "upload_deposit_receipt",
        };
      },
    },
    holdRequest,
    request,
    config
  );
}

/**
 * Refuses a new deposit hold when too many are already waiting for a transfer:
 * for this guest's email, or for the client as a whole. Paid and card bookings
 * are never counted or refused, and a hold frees its place as soon as staff
 * confirm or reject it, or it expires.
 */
async function assertDepositHoldCapacity(guestEmail: string, config: BookingApiConfig, request: RouteRequest): Promise<void> {
  const sessions = config.bookingSessions;
  if (!sessions) {
    return;
  }
  const deposit = requireDepositConfig(config);
  const perEmailLimit = deposit.maxOpenHoldsPerEmail ?? DEFAULT_MAX_OPEN_DEPOSIT_HOLDS_PER_EMAIL;
  const clientLimit = deposit.maxOpenHolds ?? DEFAULT_MAX_OPEN_DEPOSIT_HOLDS;
  const now = new Date().toISOString();

  const openForGuest = await sessions.countOpenUnpaidHolds({ paymentMethod: "manual_deposit", guestEmail, now });
  if (openForGuest >= perEmailLimit) {
    request.observability.recordSecurityEvent({
      name: "deposit_hold_guest_limit_reached",
      severity: "warn",
      route: "/api/deposit-holds",
      errorCode: "too_many_pending_deposit_bookings",
    });
    throw new ApiError(
      409,
      "too_many_pending_deposit_bookings",
      "You already have bookings waiting for a deposit. Send us the receipt for one of them, or contact us.",
      { fieldErrors: { "guest.email": ["too_many_pending_deposit_bookings"] } }
    );
  }

  const openForClient = await sessions.countOpenUnpaidHolds({ paymentMethod: "manual_deposit", now });
  if (openForClient >= clientLimit) {
    // Either a very busy day or someone blocking the calendar: staff must look.
    // Rejecting the holds nobody is paying for (the links in the staff emails)
    // frees their places at once.
    request.observability.logger.error("operational_alert", {
      alertName: "deposit_hold_cap_reached",
      severity: "warning",
      route: "/api/deposit-holds",
      openDepositHolds: openForClient,
      limit: clientLimit,
    });
    request.observability.recordSecurityEvent({
      name: "deposit_hold_client_limit_reached",
      severity: "error",
      route: "/api/deposit-holds",
      errorCode: "deposit_bookings_paused",
    });
    throw new ApiError(
      409,
      "deposit_bookings_paused",
      "Bank-transfer bookings are briefly unavailable. Please pay by card, or contact us to book.",
      { retryable: true }
    );
  }
}

/**
 * A deposit hold blocks the property on every channel, so a long TTL on a stay
 * that is imminent is a real cost. Never hold past half the time remaining until
 * check-in, and never longer than the configured maximum.
 */
export function depositHoldTtlMs(
  configuredHours: number,
  arrivalDate: string | undefined,
  nowMs = Date.now(),
  policy?: CancellationPolicy
): number {
  const configuredMs = configuredHours * 60 * 60 * 1000;
  if (!arrivalDate) {
    return configuredMs;
  }

  const msUntilCheckIn = checkInInstantMs(arrivalDate, policy) - nowMs;
  if (!Number.isFinite(msUntilCheckIn) || msUntilCheckIn <= 0) {
    return configuredMs;
  }

  // Floor of one hour so a last-minute booking still has a usable window.
  return Math.max(60 * 60 * 1000, Math.min(configuredMs, Math.floor(msUntilCheckIn / 2)));
}

async function sendDepositNotifications(input: {
  session: BookingSessionRecord;
  property: BookingProperty;
  bankInfo: DepositBankInfo;
  depositAccessToken: string;
  config: BookingApiConfig;
  request: RouteRequest;
  portalSessionSecret: string;
}): Promise<void> {
  const { session, property, bankInfo, depositAccessToken, config, request, portalSessionSecret } = input;
  const deposit = requireDepositConfig(config);
  const emailClient = createEmailClient(config.email, request.observability.logger, clientFor(config));

  // Non-fatal: the hold exists and the dates are blocked. A mail failure must
  // not roll that back, but staff need to know it happened.
  try {
    const resumeUrl = buildBookingPageUrl(session, request, config, { depositAccessToken });
    await emailClient.sendDepositInstructions(session, property.name, bankInfo, resumeUrl);
  } catch (error) {
    request.observability.logger.error("deposit_instructions_email_failed", {
      bookingSessionId: session.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  try {
    const confirmUrl = buildStaffActionUrl(deposit.staffConfirmBaseUrl, "confirm", session, portalSessionSecret, deposit.confirmTokenTtlHours, clientFor(config));
    const rejectUrl = buildStaffActionUrl(deposit.staffConfirmBaseUrl, "reject", session, portalSessionSecret, deposit.confirmTokenTtlHours, clientFor(config));

    await emailClient.sendStaffDepositReview(session, property.name, {
      confirmUrl,
      rejectUrl,
      bankInfo,
    });
  } catch (error) {
    request.observability.logger.error("staff_deposit_review_email_failed", {
      bookingSessionId: session.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export function buildStaffActionUrl(
  baseUrl: string,
  action: "confirm" | "reject",
  session: BookingSessionRecord,
  portalSessionSecret: string,
  ttlHours: number,
  client: Pick<ClientConfig, "id" | "tokens"> = defaultClient
): string {
  const token = issueSignedToken(
    {
      bookingSessionId: session.id,
      reservationPublicId: session.reservationPublicId,
      purpose: action === "confirm" ? "deposit_confirm" : "deposit_reject",
      ttlSeconds: ttlHours * 60 * 60,
    },
    portalSessionSecret,
    undefined,
    client.tokens
  );

  // The token goes in a path segment, not a query string: base64url contains no
  // "/", the router decodes each segment, and it keeps the secret out of query
  // strings that other middleware deliberately rejects.
  // The client's own route, so the token is verified with that client's keys.
  // Kalawala: /api/staff/deposit-review/{token}, as before.
  return `${baseUrl.replace(/\/+$/, "")}${apiBasePath(client)}/staff/deposit-review/${encodeURIComponent(token)}`;
}

function requireDepositConfig(config: BookingApiConfig) {
  if (!config.deposit) {
    throw new ApiError(503, "deposit_not_configured", "Manual deposit bookings are not configured.", {
      retryable: false,
    });
  }
  return config.deposit;
}
