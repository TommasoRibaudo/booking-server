/**
 * Card payments through Tilopay, for clients whose `payments.provider` is
 * "tilopay" (Jaco) or who list it in `payments.alsoAccept` (Kalawala, beside
 * PayPal). The website's side is jaco-vacation-web
 * docs/TILOPAY_CONTRACT.md; the contract is written down in
 * docs/own_booking_engine/api_contract.md.
 *
 *   POST /holds            paymentMethod "tilopay" → hold, nextAction "start_card_payment"
 *   POST /tilopay/order    { bookingSessionId } → { paymentUrl, orderId, booking }
 *   guest pays on Tilopay, comes back to <bookPath>/return/?<Tilopay's parameters>
 *   POST /tilopay/confirm  { bookingSessionId, returnQuery } → the confirmed booking
 *   POST /webhooks/tilopay Tilopay's one-shot result post
 *   reconciliation job     every few minutes, for whatever the two above missed
 *
 * Only Tilopay's own `consult` answer confirms a booking. The return query and
 * the webhook carry no signature we can rely on yet (the OrderHash algorithm is
 * private and only known from Tilopay's plugin), so they are hints that make
 * the server look the order up. The hash is still checked and logged, so the
 * first live payment shows whether it matches.
 *
 * A booking has one Tilopay order number, its reservation id. Asking for the
 * payment page again makes a new page for the same order; consult lists every
 * attempt, and any approved one pays for the booking.
 *
 * Tilopay bookings go hold_active → booking_confirmed directly (no "order
 * created" session state). A payment that lands after its hold was released
 * is recorded, flagged for a manual refund, and logged as an error for staff.
 */

import { clientFor, cardPaymentProvidersFor, tilopayEnvironmentFor } from "./clients";
import type { ClientConfig } from "./clients/types";
import { apiBasePath } from "./clientConfig";
import { BookingSessionRecord, BookingSessionRepository } from "./bookingSessions";
import { createEmailClient } from "./email";
import { buildBookingPageUrl } from "./frontendLinks";
import { HoldRecord, HoldRepository } from "./holds";
import { ApiError } from "./http/errors";
import { getHeader } from "./http/request";
import { jsonResponse } from "./http/response";
import type { PaymentRecord, PaymentRepository } from "./payments";
import type { BookingProperty } from "./propertyCatalog";
import { catalogFor } from "./propertyCatalogStore";
import { reportServerConversion } from "./serverConversions";
import { promoteSmoobuReservation } from "./smoobuPromotion";
import {
  computeTilopayOrderHash,
  createTilopayGateway,
  parseTilopayReturn,
  tilopayHashMatches,
  TilopayBillingAddress,
  TilopayGateway,
  TilopayProviderError,
  TilopayReturn,
  TilopayTransaction,
} from "./tilopayClient";
import type { ApiResponse, BookingApiConfig, ObservabilityLogger, RouteObservability, RouteRequest } from "./types";
import type { WebhookEventRepository } from "./paypalWebhooks";
import { createHash } from "crypto";

/**
 * The order number of a booking's nth payment page: its reservation id
 * (JCO-7H3K9QPA), then JCO-7H3K9QPA-2, -3... Tilopay's order numbers are
 * "unique forever" (tilopay.com/en/developers/reintentos-seguros): a second
 * payment under a used one is refused as "Duplicate transaction", which cost a
 * guest a booking on 2026-12-23. So no page ever repeats a number.
 */
function tilopayOrderNumber(reservationPublicId: string, attempt: number): string {
  return attempt <= 1 ? reservationPublicId : `${reservationPublicId}-${attempt}`;
}

/** Every order number this booking has used. A guest can pay on any page still open. */
function tilopayOrderNumbers(payment: PaymentRecord): string[] {
  const first = payment.tilopayOrderNumber;
  if (!first) return [];
  return Array.from({ length: payment.tilopayAttempts ?? 1 }, (_, index) => tilopayOrderNumber(first, index + 1));
}

/** The reservation id behind an order number: JCO-7H3K9QPA-2 → JCO-7H3K9QPA. */
function reservationIdOfOrder(orderNumber: string): string {
  return orderNumber.replace(/^([A-Za-z]+-[A-Za-z0-9]+)-\d+$/, "$1");
}

// ─── POST /tilopay/order ─────────────────────────────────────────────────────

export async function handleCreateTilopayOrder(
  body: { bookingSessionId: string; billingAddress?: TilopayBillingAddress },
  request: RouteRequest,
  config: BookingApiConfig
): Promise<ApiResponse> {
  const client = clientFor(config);
  if (!cardPaymentProvidersFor(client).includes("tilopay")) {
    throw new ApiError(404, "not_found", "Endpoint not found.");
  }
  const { sessions, payments, holds } = repositories(config);

  const session = await sessions.getById(body.bookingSessionId);
  if (!session) {
    throw new ApiError(404, "not_found", "Booking session was not found.");
  }
  if (session.paymentMethod !== "tilopay") {
    throw new ApiError(409, "invalid_booking_state", "This booking is not paid by card.");
  }
  if (session.status === "booking_confirmed") {
    throw new ApiError(409, "booking_already_confirmed", "This booking is already paid and confirmed.");
  }
  assertHoldStillOpen(session);

  const hold = await holds.getByBookingSessionId(session.id);
  if (!hold || hold.status !== "active") {
    throw new ApiError(409, "hold_expired", "The hold on these dates has expired. Please start a new search.");
  }
  const property = catalogFor(config).propertiesById.get(session.propertyId ?? "");
  if (!property) {
    throw new ApiError(409, "invalid_booking_state", "The booking session has no property associated.");
  }
  const guest = session.guest;
  if (!guest) {
    throw new ApiError(409, "invalid_booking_state", "The booking session has no guest details.");
  }

  const gateway = await createTilopayGateway(config);
  const existing = await payments.getByBookingSessionId(session.id);

  if (existing) {
    if (existing.provider !== "tilopay" || existing.tilopayOrderNumber !== session.reservationPublicId) {
      throw new ApiError(409, "invalid_booking_state", "This booking already has another payment.");
    }
    if (existing.status === "failed") {
      throw new ApiError(409, "payment_already_failed", "This payment has already failed. Please start a new booking.");
    }
    // A repeat request: the guest may have paid in another tab. Never hand out
    // a second payment page for a booking Tilopay already took money for.
    const verdict = await lookUpPayment(gateway, existing, config, request.observability.logger);
    if (verdict.kind === "approved") {
      const outcome = await settleApprovedPayment(session, existing, verdict.transaction, config, request.observability);
      if (outcome.kind === "confirmed") {
        throw new ApiError(409, "booking_already_confirmed", "This booking is already paid and confirmed.");
      }
      throw paidTooLateError();
    }
  }

  // Counted before Tilopay is asked, so a request that times out, or a second
  // one at the same moment, never leads to the same number again.
  const payment = await payments.startTilopayAttempt({
    bookingSessionId: session.id,
    orderNumber: session.reservationPublicId,
    currency: session.currency ?? "USD",
    totalAmountCents: session.totalAmountCents ?? 0,
  });
  const orderNumber = tilopayOrderNumber(session.reservationPublicId, payment.tilopayAttempts ?? 1);

  let paymentUrl: string;
  try {
    ({ paymentUrl } = await gateway.createPayment({
      orderNumber,
      amountCents: session.totalAmountCents ?? 0,
      currency: session.currency ?? "USD",
      redirectUrl: returnUrlFor(session, request, config),
      ...webhookUrlFor(config),
      language: session.language,
      customer: {
        firstName: guest.firstName,
        lastName: guest.lastName,
        email: guest.email,
        phone: guest.phone ?? "",
        country: guest.country ?? "CR",
      },
      ...(body.billingAddress ? { billingAddress: body.billingAddress } : {}),
    }));
  } catch (error) {
    request.observability.recordStateTransition({
      entityType: "payment",
      toState: "failed",
      action: "tilopay.order.create",
      success: false,
      bookingSessionId: session.id,
      reservationPublicId: session.reservationPublicId,
      provider: "tilopay",
      errorCode: error instanceof ApiError ? error.code : "unknown",
      ...(error instanceof TilopayProviderError && error.providerMessage ? { errorDetail: error.providerMessage } : {}),
    });
    throw error;
  }

  if (!existing) {
    await reportServerConversion("add_payment_info", session, config.serverConversions, request.observability.logger);
    request.observability.recordStateTransition({
      entityType: "payment",
      toState: "order_created",
      action: "tilopay.order.create",
      success: true,
      bookingSessionId: session.id,
      reservationPublicId: session.reservationPublicId,
      provider: "tilopay",
      providerObjectId: orderNumber,
    });
    const emailClient = createEmailClient(config.email, request.observability.logger, client);
    await emailClient.sendPaymentPending(session, property.name, orderNumber, buildBookingPageUrl(session, request, config));
  }

  return jsonResponse(
    200,
    {
      paymentUrl,
      orderId: orderNumber,
      booking: bookingSummary(session, property, client, { hold }),
      nextAction: "redirect_to_payment",
    },
    request.responseHeaders
  );
}

// ─── POST /tilopay/confirm ───────────────────────────────────────────────────

export async function handleConfirmTilopayPayment(
  body: { bookingSessionId: string; returnQuery: string },
  request: RouteRequest,
  config: BookingApiConfig
): Promise<ApiResponse> {
  const client = clientFor(config);
  const { sessions, payments } = repositories(config);
  const logger = request.observability.logger;

  const session = await sessions.getById(body.bookingSessionId);
  if (!session) {
    throw new ApiError(404, "not_found", "Booking session was not found.");
  }
  const payment = await payments.getByBookingSessionId(session.id);
  if (!payment || payment.provider !== "tilopay" || !payment.tilopayOrderNumber) {
    throw new ApiError(409, "invalid_booking_state", "No card payment was started for this booking.");
  }
  const property = catalogFor(config).propertiesById.get(session.propertyId ?? "");

  // Repeat call (reload, "Try again"): the confirmed booking again.
  if (session.status === "booking_confirmed" && isSettled(payment)) {
    return jsonResponse(200, confirmedResponse(session, payment, property, client), request.responseHeaders);
  }

  const returned = parseTilopayReturn(new URLSearchParams(body.returnQuery));
  if (returned.order && !tilopayOrderNumbers(payment).includes(returned.order)) {
    logger.warn("tilopay_return_order_mismatch", { bookingSessionId: session.id, returnedOrder: returned.order });
    throw new ApiError(409, "payment_reference_mismatch", "This payment does not belong to this booking.");
  }
  await logReturnHashCheck("return", returned, payment, session, config, logger);

  const gateway = await createTilopayGateway(config);
  const verdict = await lookUpPayment(gateway, payment, config, logger);

  if (verdict.kind === "approved") {
    const outcome = await settleApprovedPayment(session, payment, verdict.transaction, config, request.observability);
    if (outcome.kind === "paid_too_late") {
      throw paidTooLateError();
    }
    const latestPayment = (await payments.getByBookingSessionId(session.id)) ?? payment;
    return jsonResponse(200, confirmedResponse(outcome.session, latestPayment, property, client), request.responseHeaders);
  }

  if (verdict.kind === "unverifiable") {
    throw new ApiError(409, "payment_not_verified", "We could not verify this payment. Please contact us before paying again.");
  }

  // Tilopay sent the guest back as approved, but its lookup shows no approval
  // (yet). The card may have been charged: never offer to pay again, even if the
  // hold has ended. A reload, the webhook or reconciliation confirms it later.
  if (returned.code === "1") {
    logger.warn("tilopay_approved_return_not_found", { bookingSessionId: session.id, orderNumber: payment.tilopayOrderNumber });
    throw new ApiError(409, "payment_not_verified", "We could not verify this payment. Please contact us before paying again.");
  }

  // Given up on after the hold ended, and Tilopay still shows no payment.
  if (payment.status === "failed") {
    throw new ApiError(409, "payment_already_failed", "This payment has already failed. Please start a new booking.");
  }

  // Not paid. The dates stay held while the hold lasts, and the site offers to pay again.
  assertHoldStillOpen(session);
  if (returned.cancelled) {
    throw new ApiError(409, "payment_cancelled", "The payment was cancelled. Nothing was charged.");
  }
  if (returned.code && returned.code !== "1" && returned.code.toLowerCase() !== "pending") {
    throw new ApiError(402, "payment_declined", "The card payment was declined. Nothing was charged.");
  }
  throw new ApiError(409, "payment_not_completed", "The payment was not completed. Nothing was charged.");
}

/**
 * Before a guest lets go of a Tilopay hold: has Tilopay taken money for it?
 * True when no card payment was started or Tilopay reports none approved.
 * Anything else (paid, an approval we can't match, Tilopay unreachable) keeps
 * the hold, so a paid booking is never dropped.
 */
export async function tilopayHoldIsUnpaid(
  session: BookingSessionRecord,
  config: BookingApiConfig,
  logger: ObservabilityLogger
): Promise<boolean> {
  const payment = await config.payments?.getByBookingSessionId(session.id);
  if (!payment || payment.provider !== "tilopay" || !payment.tilopayOrderNumber) {
    return true;
  }
  if (isSettled(payment)) {
    return false;
  }
  try {
    const gateway = await createTilopayGateway(config);
    const verdict = await lookUpPayment(gateway, payment, config, logger);
    return verdict.kind === "not_paid";
  } catch (error) {
    logger.warn("tilopay_release_check_failed", {
      bookingSessionId: session.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

// ─── POST /webhooks/tilopay ──────────────────────────────────────────────────

/**
 * Tilopay posts the result once, no retries, and treats anything but 200 as a
 * failure. It carries no signature header: the payload only names an order,
 * which is then looked up with consult like any return. So this always answers
 * 200 once the event is recorded, and the reconciliation job covers the rest.
 */
export async function handleTilopayWebhook(request: RouteRequest, config: BookingApiConfig): Promise<ApiResponse> {
  const logger = request.observability.logger;
  const returned = parseTilopayReturn(webhookFields(request));
  const ok = () => jsonResponse(200, { received: true }, request.responseHeaders);

  if (!returned.order) {
    logger.warn("tilopay_webhook_without_order", { contentType: getHeader(request.headers, "content-type") ?? "none" });
    return ok();
  }

  const webhookEvents = config.webhookEvents as WebhookEventRepository | undefined;
  const externalEventId = `${returned.order}:${returned.tpt || "none"}:${returned.code || "none"}`;
  if (webhookEvents) {
    const { inserted } = await webhookEvents.insertIfNew({
      provider: "tilopay",
      externalEventId,
      eventType: returned.code === "1" ? "payment.approved" : "payment.not_approved",
      payloadHash: createHash("sha256").update(request.rawBody ?? JSON.stringify(request.body ?? {})).digest("hex"),
      payload: { order: returned.order, tpt: returned.tpt, code: returned.code },
    });
    if (!inserted) {
      logger.info("tilopay_webhook_duplicate", { order: returned.order });
      return ok();
    }
  }

  const { sessions, payments } = repositories(config);
  const session = await sessions.getByReservationPublicId(reservationIdOfOrder(returned.order)).catch(() => undefined);
  const payment = session ? await payments.getByBookingSessionId(session.id) : undefined;
  if (!session || !payment || !tilopayOrderNumbers(payment).includes(returned.order)) {
    logger.warn("tilopay_webhook_unknown_order", { order: returned.order });
    await webhookEvents?.markProcessed("tilopay", externalEventId, "ignored");
    return ok();
  }

  await logReturnHashCheck("webhook", returned, payment, session, config, logger);

  if (isSettled(payment) || returned.code !== "1") {
    // Nothing to do: already settled, or not a payment. A decline needs no
    // action; the hold runs out on its own.
    await webhookEvents?.markProcessed("tilopay", externalEventId, "processed");
    return ok();
  }

  try {
    const gateway = await createTilopayGateway(config);
    const verdict = await lookUpPayment(gateway, payment, config, logger);
    if (verdict.kind === "approved") {
      await settleApprovedPayment(session, payment, verdict.transaction, config, request.observability);
    }
    await webhookEvents?.markProcessed("tilopay", externalEventId, "processed");
  } catch (error) {
    // Still 200: Tilopay never retries, and reconciliation will look again.
    logger.error("tilopay_webhook_processing_failed", {
      order: returned.order,
      error: error instanceof Error ? error.message : String(error),
    });
    await webhookEvents?.markProcessed("tilopay", externalEventId, "failed").catch(() => undefined);
  }
  return ok();
}

/**
 * The webhook's fields. Tilopay's docs show JSON, but the first live payment
 * (2026-12-23) was posted with another Content-Type and refused with a 415. So
 * this goes by what the body is, not by its header: JSON, multipart, or a form.
 */
function webhookFields(request: RouteRequest): URLSearchParams | Record<string, unknown> {
  if (request.body && typeof request.body === "object") {
    return request.body as Record<string, unknown>;
  }
  const raw = request.rawBody ?? "";
  if (/^\s*--/.test(raw)) {
    const parts = raw.matchAll(/name="([^"]+)"[^\r\n]*\r?\n(?:[^\r\n]+\r?\n)*\r?\n([^\r\n]*)/g);
    return Object.fromEntries([...parts].map(([, name, value]) => [name, value]));
  }
  return new URLSearchParams(raw.trim());
}

// ─── Reconciliation ──────────────────────────────────────────────────────────

export interface TilopayReconciliationResult {
  processed: number;
  confirmed: number;
  paidTooLate: number;
  markedFailed: number;
  stillPending: number;
  providerErrors: number;
}

/**
 * Looks up every Tilopay order still waiting (order_created). Approved →
 * settle it as the return would have. Not approved once the hold is gone →
 * failed. Otherwise leave it for the next run.
 */
export async function reconcileTilopayPayments(
  config: BookingApiConfig,
  logger: ObservabilityLogger,
  options: { gateway?: TilopayGateway } = {}
): Promise<TilopayReconciliationResult> {
  const result: TilopayReconciliationResult = {
    processed: 0,
    confirmed: 0,
    paidTooLate: 0,
    markedFailed: 0,
    stillPending: 0,
    providerErrors: 0,
  };
  const { sessions, payments } = repositories(config);
  const pending = await payments.listTilopayByStatus("order_created");
  if (pending.length === 0) {
    return result;
  }
  const gateway = options.gateway ?? (await createTilopayGateway(config));
  const observability = jobObservability(logger);

  for (const payment of pending) {
    result.processed += 1;
    try {
      const session = await sessions.getById(payment.bookingSessionId);
      if (!session) {
        logger.error("tilopay_reconciliation_missing_session", { bookingSessionId: payment.bookingSessionId });
        continue;
      }
      const verdict = await lookUpPayment(gateway, payment, config, logger);
      if (verdict.kind === "approved") {
        const outcome = await settleApprovedPayment(session, payment, verdict.transaction, config, observability);
        if (outcome.kind === "confirmed") result.confirmed += 1;
        else result.paidTooLate += 1;
        continue;
      }
      if (verdict.kind === "not_paid" && session.status !== "hold_active") {
        await payments.markFailed(session.id);
        result.markedFailed += 1;
        logger.info("tilopay_reconciliation_marked_failed", { bookingSessionId: session.id, sessionStatus: session.status });
        continue;
      }
      result.stillPending += 1;
    } catch (error) {
      result.providerErrors += 1;
      logger.warn("tilopay_reconciliation_failed", {
        bookingSessionId: payment.bookingSessionId,
        errorCode: error instanceof ApiError ? error.code : "unknown",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  logger.info("tilopay_reconciliation_completed", { ...result });
  return result;
}

// ─── Shared core ─────────────────────────────────────────────────────────────

type PaymentVerdict =
  | { kind: "approved"; transaction: TilopayTransaction }
  | { kind: "not_paid" }
  /** Tilopay reports an approval we must not act on: wrong mode, amount or currency. Staff must look. */
  | { kind: "unverifiable" };

/**
 * Asks Tilopay what happened to every order number of this payment. An approval counts only when it is
 * in the mode this client expects and for exactly the amount and currency
 * recorded, so a test payment never confirms a real stay, and a payment for a
 * different amount never confirms this one.
 */
async function lookUpPayment(
  gateway: TilopayGateway,
  payment: PaymentRecord,
  config: BookingApiConfig,
  logger: ObservabilityLogger
): Promise<PaymentVerdict> {
  const transactions = (await Promise.all(tilopayOrderNumbers(payment).map((order) => gateway.consult(order)))).flat();
  const approved = transactions.filter((transaction) => transaction.approved);
  if (approved.length === 0) {
    return { kind: "not_paid" };
  }

  const expectedEnvironment = tilopayEnvironmentFor(clientFor(config));
  const matching = approved.filter(
    (transaction) =>
      transaction.environment === expectedEnvironment &&
      transaction.amountCents === payment.totalAmountCents &&
      transaction.currency === payment.currency
  );

  if (approved.length > 1) {
    // Two tabs, two payments: one confirms, staff refund the other.
    logger.error("tilopay_multiple_approved_payments", {
      bookingSessionId: payment.bookingSessionId,
      orderNumber: payment.tilopayOrderNumber,
      transactionIds: approved.map((transaction) => transaction.transactionId),
    });
    raisePaymentAlert(logger, "tilopay.payment.duplicate", "tilopay_multiple_approved_payments", payment);
  }

  if (matching.length === 0) {
    logger.error("tilopay_approved_payment_rejected", {
      bookingSessionId: payment.bookingSessionId,
      orderNumber: payment.tilopayOrderNumber,
      expected: { environment: expectedEnvironment, amountCents: payment.totalAmountCents, currency: payment.currency },
      reported: approved.map(({ transactionId, environment, amountCents, currency }) => ({
        transactionId,
        environment,
        amountCents,
        currency,
      })),
    });
    raisePaymentAlert(logger, "tilopay.payment.verify", "tilopay_approved_payment_rejected", payment);
    return { kind: "unverifiable" };
  }

  return { kind: "approved", transaction: matching[0] };
}

type SettleOutcome = { kind: "confirmed"; session: BookingSessionRecord } | { kind: "paid_too_late" };

/**
 * Records a verified payment and confirms its booking. Safe to run from the
 * return, the webhook and reconciliation at once: every step is a guarded
 * transition, and only the request that confirms sends the email.
 */
async function settleApprovedPayment(
  session: BookingSessionRecord,
  payment: PaymentRecord,
  transaction: TilopayTransaction,
  config: BookingApiConfig,
  observability: RouteObservability
): Promise<SettleOutcome> {
  const { sessions, payments, holds } = repositories(config);
  const logger = observability.logger;
  const capturedAt = new Date().toISOString();

  await payments.markTilopayCaptured({
    bookingSessionId: session.id,
    transactionId: transaction.transactionId,
    authCode: transaction.authCode,
    capturedAt,
  });

  let confirmed: BookingSessionRecord;
  let justConfirmed = false;
  try {
    confirmed = await sessions.markCardPaymentConfirmed({ bookingSessionId: session.id, confirmedAt: capturedAt });
    justConfirmed = true;
  } catch (error) {
    const latest = await sessions.getById(session.id);
    if (latest?.status === "booking_confirmed") {
      confirmed = latest;
    } else {
      // The hold ran out (or staff released it) before the money arrived. The
      // dates may be someone else's now: never confirm, refund by hand.
      await payments.markRefundFlagged({ bookingSessionId: session.id, flaggedAt: capturedAt });
      logger.error("tilopay_paid_after_hold_released", {
        bookingSessionId: session.id,
        reservationPublicId: session.reservationPublicId,
        sessionStatus: latest?.status,
        transactionId: transaction.transactionId,
        amountCents: transaction.amountCents,
        currency: transaction.currency,
      });
      raisePaymentAlert(logger, "tilopay.payment.confirm", "tilopay_paid_after_hold_released", payment);
      return { kind: "paid_too_late" };
    }
  }

  if (!justConfirmed) {
    return { kind: "confirmed", session: confirmed };
  }

  observability.recordStateTransition({
    entityType: "booking_session",
    fromState: "hold_active",
    toState: "booking_confirmed",
    action: "tilopay.payment.confirm",
    success: true,
    bookingSessionId: session.id,
    reservationPublicId: session.reservationPublicId,
    provider: "tilopay",
    providerObjectId: transaction.transactionId,
  });
  await reportServerConversion("purchase", confirmed, config.serverConversions, logger);

  const hold = await holds.getByBookingSessionId(session.id).catch(() => undefined);
  if (hold) {
    await convertHoldAndPromote(confirmed, hold, holds, transaction, capturedAt, config, observability);
  }

  const property = catalogFor(config).propertiesById.get(session.propertyId ?? "");
  try {
    const emailClient = createEmailClient(config.email, logger, clientFor(config));
    await emailClient.sendBookingConfirmed(confirmed, property?.name ?? "", transaction.transactionId);
  } catch (error) {
    logger.error("booking_confirmed_email_failed", {
      bookingSessionId: session.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return { kind: "confirmed", session: confirmed };
}

async function convertHoldAndPromote(
  session: BookingSessionRecord,
  hold: HoldRecord,
  holds: HoldRepository,
  transaction: TilopayTransaction,
  confirmedAt: string,
  config: BookingApiConfig,
  observability: RouteObservability
): Promise<void> {
  // Converted first, so the expiry sweep can never cancel the Smoobu
  // reservation of a paid booking, even if promotion fails.
  const converted = await holds.markHoldConfirmed(hold.id).catch(() => hold);
  if (converted.status !== "converted") {
    observability.logger.error("booking_confirmed_hold_already_expired", {
      bookingSessionId: session.id,
      holdId: hold.id,
      holdStatus: converted.status,
    });
  }
  await promoteSmoobuReservation(
    {
      session,
      hold: converted,
      notice: [
        "Confirmed: card payment received through Tilopay.",
        `Reservation ID: ${session.reservationPublicId}`,
        `Tilopay transaction: ${transaction.transactionId}`,
        `Confirmed at: ${confirmedAt}`,
      ].join("\n"),
      amountCents: transaction.amountCents,
    },
    holds,
    config,
    observability
  ).catch((error) => {
    observability.logger.warn("smoobu_promotion_unexpected_error", {
      bookingSessionId: session.id,
      error: error instanceof Error ? error.message : String(error),
    });
  });
}

/**
 * Logs whether Tilopay's OrderHash matches what its plugin computes. Nothing
 * depends on it (consult decides); it tells us on the first live payment
 * whether the hash can later be enforced.
 */
async function logReturnHashCheck(
  source: "return" | "webhook",
  returned: TilopayReturn,
  payment: PaymentRecord,
  session: BookingSessionRecord,
  config: BookingApiConfig,
  logger: ObservabilityLogger
): Promise<void> {
  if (!returned.orderHash || !returned.tpt) {
    logger.info("tilopay_order_hash_check", { source, result: "absent", bookingSessionId: session.id });
    return;
  }
  try {
    const secrets = await config.secrets.getSecrets();
    const expected = computeTilopayOrderHash({
      credentials: {
        apiKey: secrets.tilopayApiKey ?? "",
        apiUser: secrets.tilopayApiUser ?? "",
        apiPassword: secrets.tilopayApiPassword ?? "",
      },
      tpt: returned.tpt,
      orderNumber: returned.order || (payment.tilopayOrderNumber ?? ""),
      amountCents: payment.totalAmountCents,
      currency: payment.currency,
      code: returned.code,
      auth: returned.auth,
      email: session.guest?.email ?? "",
    });
    const result = tilopayHashMatches(returned.orderHash, expected) ? "match" : "mismatch";
    logger[result === "match" ? "info" : "warn"]("tilopay_order_hash_check", { source, result, bookingSessionId: session.id });
  } catch (error) {
    logger.warn("tilopay_order_hash_check", {
      source,
      result: "error",
      bookingSessionId: session.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function repositories(config: BookingApiConfig): {
  sessions: BookingSessionRepository;
  payments: PaymentRepository;
  holds: HoldRepository;
} {
  if (!config.bookingSessions || !config.payments || !config.holds) {
    throw new ApiError(503, "database_unavailable", "Booking storage is not configured.", { retryable: true });
  }
  return { sessions: config.bookingSessions, payments: config.payments, holds: config.holds };
}

function isSettled(payment: PaymentRecord): boolean {
  return payment.status === "captured" || payment.status === "refund_flagged" || payment.status === "paid";
}

/** Throws the error the site shows as "the dates are gone" when the hold is no longer open. */
function assertHoldStillOpen(session: BookingSessionRecord): void {
  if (session.status === "hold_active") {
    if (session.expiresAt && Date.parse(session.expiresAt) <= Date.now()) {
      throw new ApiError(409, "hold_expired", "The hold on these dates has expired. Please start a new search.");
    }
    return;
  }
  if (session.status === "hold_expired" || session.status === "expired") {
    throw new ApiError(409, "hold_expired", "The hold on these dates has expired. Please start a new search.");
  }
  throw new ApiError(409, "invalid_booking_state", "This booking can no longer be paid.");
}

function paidTooLateError(): ApiError {
  return new ApiError(
    409,
    "payment_received_after_hold_expired",
    "Your payment arrived after the hold on these dates ended. We'll contact you to rebook or refund it in full."
  );
}

/**
 * Where Tilopay sends the guest back: the client's own return page, in the
 * guest's language. The request's Origin is used only when it is one of the
 * client's allowed origins, so a caller can't send guests elsewhere.
 */
function returnUrlFor(session: BookingSessionRecord, request: RouteRequest, config: BookingApiConfig): string {
  const origin = getHeader(request.headers, "origin")?.trim().replace(/\/+$/, "");
  // Kalawala's Lambda has no BOOKING_PAGE_BASE_URL, so its own site origin
  // (links.siteOrigin) is the last fallback.
  const fallback = (config.bookingPageBaseUrl || clientFor(config).links.siteOrigin || "").trim().replace(/\/+$/, "");
  const base = origin && config.allowedOrigins.includes(origin) ? origin : fallback;
  if (!base) {
    throw new ApiError(503, "booking_page_not_configured", "The booking page address is not configured.", { retryable: false });
  }
  return `${base}${clientFor(config).links.bookPath(session.language)}/return/`;
}

/** The webhook address, when the server knows its own public URL. */
function webhookUrlFor(config: BookingApiConfig): { webhookUrl?: string } {
  const base = config.deposit?.staffConfirmBaseUrl?.trim().replace(/\/+$/, "");
  return base ? { webhookUrl: `${base}${apiBasePath(clientFor(config))}/webhooks/tilopay` } : {};
}

function bookingSummary(
  session: BookingSessionRecord,
  property: BookingProperty | undefined,
  client: ClientConfig,
  extra: { hold?: HoldRecord; confirmedAt?: string } = {}
) {
  return {
    bookingSessionId: session.id,
    reservationPublicId: session.reservationPublicId,
    status: session.status,
    language: session.language,
    arrivalDate: session.arrivalDate,
    departureDate: session.departureDate,
    guests: session.guests,
    ...(extra.confirmedAt ? { confirmedAt: extra.confirmedAt } : {}),
    ...(property
      ? {
          property: {
            propertyId: property.propertyId,
            slug: property.slug,
            listingUrl: client.links.listingPath(property.slug, session.language),
            name: property.name,
          },
        }
      : {}),
    price: {
      currency: session.currency,
      totalAmountCents: session.totalAmountCents,
    },
    ...(extra.hold ? { hold: { status: extra.hold.status, expiresAt: extra.hold.expiresAt } } : {}),
  };
}

function confirmedResponse(
  session: BookingSessionRecord,
  payment: PaymentRecord,
  property: BookingProperty | undefined,
  client: ClientConfig
) {
  return {
    booking: bookingSummary(session, property, client, { confirmedAt: session.confirmedAt }),
    payment: {
      method: "tilopay",
      status: payment.status,
      orderId: payment.tilopayOrderNumber,
      transactionId: payment.tilopayTransactionId,
      capturedAt: payment.capturedAt,
    },
  };
}

/**
 * Money Tilopay took that didn't become a confirmed booking. Written as the
 * operational alert the "booking state transition failed" alarm already counts
 * (infra/cloudwatch.tf), so it emails the alert list for every client without
 * an alarm of its own. The log line carries the client.
 */
function raisePaymentAlert(logger: ObservabilityLogger, action: string, errorCode: string, payment: PaymentRecord): void {
  logger.error("operational_alert", {
    alertName: "booking_state_transition_failed",
    severity: "critical",
    entityType: "payment",
    action,
    errorCode,
    bookingSessionId: payment.bookingSessionId,
    orderNumber: payment.tilopayOrderNumber,
  });
}

function jobObservability(logger: ObservabilityLogger): RouteObservability {
  return {
    logger,
    recordProviderCall: (observation) => logger.debug("tilopay_job_provider_call", { ...observation }),
    recordStateTransition: (observation) => {
      if (observation.success) {
        logger.info("tilopay_job_state_transition", { ...observation });
        return;
      }
      logger.error("operational_alert", {
        ...observation,
        alertName: "booking_state_transition_failed",
        severity: "critical",
      });
    },
    recordSecurityEvent: (observation) => logger.warn("tilopay_job_security_event", { ...observation }),
  };
}
