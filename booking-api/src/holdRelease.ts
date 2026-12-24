/**
 * holdRelease.ts — POST /api/holds/:bookingSessionId/release
 *
 * A guest letting go of their own unpaid hold, so they can pick another
 * payment method (the site then creates a fresh hold) or leave without the
 * dates staying blocked until the hold expires.
 *
 * Auth is the same as resuming the hold (holdResume.ts): a card hold's
 * bookingSessionId alone, a manual-deposit hold's deposit_access bearer token.
 *
 * Never releases a booking that money has reached:
 * - a Tilopay hold is checked with Tilopay first (tilopayHoldIsUnpaid);
 * - a PayPal order is only ever captured by this server, from
 *   paypal_order_created, so once the session is cancelled a later approval
 *   can't be captured;
 * - a manual-deposit hold with a receipt uploaded belongs to staff.
 * The session moves first (a guarded update); Smoobu is only touched when that
 * update won. A repeat call finishes a release whose Smoobu step failed.
 */

import { clientFor } from "./clients";
import { GUEST_RELEASED_HOLD_REASON } from "./bookingSessions";
import { requireDepositAccess } from "./depositReceipt";
import { ApiError } from "./http/errors";
import { getHeader } from "./http/request";
import { jsonResponse } from "./http/response";
import { createSmoobuClient, SmoobuProviderError } from "./smoobuClient";
import { tilopayHoldIsUnpaid } from "./tilopayPayments";
import { ApiResponse, BookingApiConfig, RouteRequest } from "./types";

export async function handleReleaseHold(
  bookingSessionId: string,
  request: RouteRequest,
  config: BookingApiConfig
): Promise<ApiResponse> {
  const sessions = config.bookingSessions;
  const holds = config.holds;
  if (!sessions || !holds) {
    throw new ApiError(503, "database_unavailable", "Booking storage is not configured.", { retryable: true });
  }
  const logger = request.observability.logger;

  const session = await sessions.getById(bookingSessionId);
  if (!session) {
    throw new ApiError(404, "not_found", "Booking session was not found.");
  }
  if (session.paymentMethod === "manual_deposit") {
    await requireDepositAccess(session.id, getHeader(request.headers, "authorization"), config);
  }

  const alreadyReleased =
    session.status === "cancelled" &&
    session.cancelledBy === "guest" &&
    session.cancellationReason === GUEST_RELEASED_HOLD_REASON;

  if (!alreadyReleased) {
    if (session.status === "booking_confirmed") {
      throw new ApiError(409, "booking_already_confirmed", "This booking is already paid and confirmed.");
    }
    if (session.paymentMethod === "manual_deposit" && session.depositReceiptS3Key) {
      throw new ApiError(
        409,
        "deposit_under_review",
        "We already have your payment receipt, so the booking can't be changed here. Please contact us."
      );
    }
    if (session.paymentMethod === "tilopay" && !(await tilopayHoldIsUnpaid(session, config, logger))) {
      throw new ApiError(
        409,
        "payment_may_be_complete",
        "Your card payment may have gone through, so the booking can't be changed here. Please contact us."
      );
    }

    const released = await sessions.markReleasedByGuest({
      bookingSessionId: session.id,
      cancelledAt: new Date().toISOString(),
    });
    if (!released) {
      const current = (await sessions.getById(session.id)) ?? session;
      if (current.status === "booking_confirmed") {
        throw new ApiError(409, "booking_already_confirmed", "This booking is already paid and confirmed.");
      }
      throw new ApiError(409, "hold_not_releasable", "This hold can no longer be changed.");
    }

    request.observability.recordStateTransition({
      entityType: "booking_session",
      fromState: session.status,
      toState: "cancelled",
      action: "guest.release_hold",
      success: true,
      bookingSessionId: session.id,
      reservationPublicId: session.reservationPublicId,
    });
  }

  const hold = await holds.getByBookingSessionId(session.id);
  if (hold && hold.status !== "cancelled") {
    if (hold.smoobuReservationId) {
      try {
        const smoobuClient = await createSmoobuClient(config);
        await smoobuClient.cancelReservation(hold.smoobuReservationId, request.observability);
      } catch (error) {
        if (!(error instanceof SmoobuProviderError && error.providerStatusCode === 404)) {
          logger.error("guest_hold_release_smoobu_failed", {
            bookingSessionId: session.id,
            smoobuReservationId: hold.smoobuReservationId,
            error: error instanceof Error ? error.message : String(error),
          });
          throw new ApiError(502, "provider_error", "Could not release the dates. Please try again.", {
            retryable: true,
          });
        }
      }
    }
    await holds.cancelHold(hold.id);
  }

  logger.info("guest_hold_released", {
    bookingSessionId: session.id,
    reservationPublicId: session.reservationPublicId,
    paymentMethod: session.paymentMethod,
    client: clientFor(config).id,
  });

  return jsonResponse(
    200,
    { bookingSessionId: session.id, reservationPublicId: session.reservationPublicId, status: "released" },
    request.responseHeaders
  );
}
