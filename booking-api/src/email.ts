/**
 * email.ts
 *
 * Thin SES email client and high-level send helpers for each booking state.
 * Uses the AWS SDK v3 SES client available in the Lambda runtime (no extra
 * npm dependency needed — @aws-sdk/* packages are bundled in the Lambda
 * Node.js 18+ managed runtime).
 *
 * The client is intentionally lazy-loaded so unit tests can run without
 * real AWS credentials.
 */

import type { BookingLanguage, BookingSessionRecord } from "./bookingSessions";
import { defaultClient } from "./clients";
import type { ClientConfig, EmailStrings, PaymentProvider, ProviderEmailStrings } from "./clients/types";
import type { ObservabilityLogger } from "./types";
import {
  EmailTemplateInput,
  renderBookingConfirmedEmail,
  renderCancelledEmail,
  renderDepositConfirmedEmail,
  renderDepositHandoffEmail,
  renderDepositInstructionsEmail,
  renderDepositReminderEmail,
  renderDepositRejectedEmail,
  renderGuestCancellationEmail,
  renderStaffDepositReviewEmail,
  renderHoldCreatedEmail,
  renderPaymentPendingEmail,
  renderStaffCancellationEmail,
  renderStaffCancellationRequestEmail,
  renderStaffHelpRequestEmail,
} from "./emailTemplates";

// ─── Config ───────────────────────────────────────────────────────────────────

export interface EmailConfig {
  /** SES from-address, e.g. "reservations@kalawala.com" */
  fromAddress: string;
  /** AWS region for SES, e.g. "us-east-1" */
  region: string;
  /** Set to true to skip actual SES calls (useful in local/test environments). */
  disabled?: boolean;
  /** SES configuration set name for delivery tracking (bounces, complaints, etc.). */
  configurationSetName?: string;
  /**
   * Internal address for operational alerts (guest cancellations, deposit
   * reviews). Unset means those notifications are skipped with a warning rather
   * than failing the guest request that triggered them.
   */
  staffNotificationEmail?: string;
  /** WhatsApp contact URL shown in deposit handoff emails. Defaults to env CONTACT_WHATSAPP_URL. */
  contactWhatsAppUrl?: string;
  /** Contact email address shown in deposit handoff emails. Defaults to env CONTACT_EMAIL. */
  contactEmail?: string;
}

// ─── SES send (lazy-loaded AWS SDK) ──────────────────────────────────────────

interface SesInput {
  from: string;
  to: string;
  subject: string;
  html: string;
  text: string;
  region: string;
  configurationSetName?: string;
}

/**
 * Sends an email via SES using the AWS SDK v3.
 * The SDK is require()'d at call time so the module can be imported in tests
 * without triggering AWS credential resolution.
 */
async function sesSend(input: SesInput): Promise<void> {
  // Dynamic import keeps the module testable without AWS credentials.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { SESClient, SendEmailCommand } = require("@aws-sdk/client-ses") as typeof import("@aws-sdk/client-ses");

  const client = new SESClient({ region: input.region });
  const command = new SendEmailCommand({
    Source: input.from,
    Destination: { ToAddresses: [input.to] },
    Message: {
      Subject: { Data: input.subject, Charset: "UTF-8" },
      Body: {
        Html: { Data: input.html, Charset: "UTF-8" },
        Text: { Data: input.text, Charset: "UTF-8" },
      },
    },
    ...(input.configurationSetName ? { ConfigurationSetName: input.configurationSetName } : {}),
  });

  await client.send(command);
}

// ─── EmailClient ─────────────────────────────────────────────────────────────

export class EmailClient {
  constructor(
    private readonly config: EmailConfig,
    private readonly logger: ObservabilityLogger,
    private readonly client: ClientConfig = defaultClient
  ) {}

  private async send(
    to: string,
    subject: string,
    html: string,
    text: string,
    context: Record<string, unknown>
  ): Promise<void> {
    if (this.config.disabled) {
      this.logger.info("email_send_skipped_disabled", { to, subject, ...context });
      return;
    }

    try {
      await sesSend({
        from: this.config.fromAddress,
        to,
        subject,
        html,
        text,
        region: this.config.region,
        configurationSetName: this.config.configurationSetName,
      });
      this.logger.info("email_sent", { to, subject, ...context });
    } catch (error) {
      // Email failures are non-fatal — log and continue.
      // The booking state machine has already transitioned; a failed email
      // should not roll back a confirmed booking.
      this.logger.error("email_send_failed", {
        to,
        subject,
        error: error instanceof Error ? error.message : String(error),
        ...context,
      });
    }
  }

  async sendHoldCreated(session: BookingSessionRecord, propertyName: string): Promise<void> {
    if (!session.guest?.email) return;
    const input = buildTemplateInput(session, propertyName, this.client);
    const { subject, html, text } = renderHoldCreatedEmail(input);
    await this.send(session.guest.email, subject, html, text, {
      template: "hold_created",
      reservationPublicId: session.reservationPublicId,
      bookingSessionId: session.id,
    });
  }

  async sendPaymentPending(
    session: BookingSessionRecord,
    propertyName: string,
    paypalOrderId: string,
    paypalResumeUrl?: string
  ): Promise<void> {
    if (!session.guest?.email) return;
    const input: EmailTemplateInput = {
      ...buildTemplateInput(session, propertyName, this.client),
      paypalOrderId,
      ...(paypalResumeUrl ? { paypalResumeUrl } : {}),
    };
    const { subject, html, text } = renderPaymentPendingEmail(input);
    await this.send(session.guest.email, subject, html, text, {
      template: "payment_pending",
      reservationPublicId: session.reservationPublicId,
      bookingSessionId: session.id,
    });
  }

  async sendBookingConfirmed(
    session: BookingSessionRecord,
    propertyName: string,
    paypalCaptureId?: string
  ): Promise<void> {
    if (!session.guest?.email) return;
    const input: EmailTemplateInput = {
      ...buildTemplateInput(session, propertyName, this.client),
      paypalCaptureId,
      confirmedAt: session.confirmedAt,
    };
    const { subject, html, text } = renderBookingConfirmedEmail(input);
    await this.send(session.guest.email, subject, html, text, {
      template: "booking_confirmed",
      reservationPublicId: session.reservationPublicId,
      bookingSessionId: session.id,
    });
  }

  /**
   * Guest-facing confirmation of a self-service cancellation.
   *
   * `refundExpected` is false for cancellations inside the no-refund window, so
   * the guest is not told to expect money back that isn't coming.
   */
  async sendGuestCancellation(
    session: BookingSessionRecord,
    propertyName: string,
    options: { paypalCaptureId?: string; refundExpected: boolean }
  ): Promise<void> {
    if (!session.guest?.email) return;
    const input: EmailTemplateInput = {
      ...buildTemplateInput(session, propertyName, this.client),
      ...(options.paypalCaptureId ? { paypalCaptureId: options.paypalCaptureId } : {}),
      refundExpected: options.refundExpected,
      ...(session.cancellationReason ? { cancellationReason: session.cancellationReason } : {}),
    };
    const { subject, html, text } = renderGuestCancellationEmail(input);
    await this.send(session.guest.email, subject, html, text, {
      template: "guest_cancellation",
      reservationPublicId: session.reservationPublicId,
      bookingSessionId: session.id,
    });
  }

  /**
   * Operational alert so staff know to issue the refund by hand. Skipped with a
   * warning when no staff address is configured — a missing internal address
   * must never fail the guest's cancellation.
   */
  async sendStaffCancellationAlert(
    session: BookingSessionRecord,
    propertyName: string,
    options: { paypalCaptureId?: string; refundExpected: boolean }
  ): Promise<void> {
    const recipient = this.config.staffNotificationEmail;
    if (!recipient) {
      this.logger.warn("staff_notification_email_not_configured", {
        template: "staff_cancellation",
        reservationPublicId: session.reservationPublicId,
      });
      return;
    }

    const input: EmailTemplateInput = {
      ...buildTemplateInput(session, propertyName, this.client),
      ...(options.paypalCaptureId ? { paypalCaptureId: options.paypalCaptureId } : {}),
      refundExpected: options.refundExpected,
      ...(session.cancellationReason ? { cancellationReason: session.cancellationReason } : {}),
    };
    const { subject, html, text } = renderStaffCancellationEmail(input);
    await this.send(recipient, subject, html, text, {
      template: "staff_cancellation",
      reservationPublicId: session.reservationPublicId,
      bookingSessionId: session.id,
    });
  }

  /**
   * Forwards a guest's portal help-request message to staff. Skipped with a
   * warning when no staff address is configured — same non-fatal shape as the
   * other staff-facing sends, since this is called from a route that must
   * still return 200 to the guest either way.
   */
  async sendStaffHelpRequest(
    session: BookingSessionRecord,
    propertyName: string,
    options: { type?: string; message: string }
  ): Promise<void> {
    const recipient = this.config.staffNotificationEmail;
    if (!recipient) {
      this.logger.warn("staff_notification_email_not_configured", {
        template: "staff_help_request",
        reservationPublicId: session.reservationPublicId,
      });
      return;
    }

    const input: EmailTemplateInput = {
      ...buildTemplateInput(session, propertyName, this.client),
      ...(options.type ? { helpRequestType: options.type } : {}),
      guestMessage: options.message,
    };
    const { subject, html, text } = renderStaffHelpRequestEmail(input);
    await this.send(recipient, subject, html, text, {
      template: "staff_help_request",
      reservationPublicId: session.reservationPublicId,
      bookingSessionId: session.id,
    });
  }

  /**
   * Forwards a guest's portal cancellation *request* to staff — the booking
   * is still `booking_confirmed` at this point, nothing has been cancelled.
   * Distinct from sendStaffCancellationAlert, which fires after the guest's
   * self-service cancel endpoint has already cancelled the booking.
   */
  async sendStaffCancellationRequest(
    session: BookingSessionRecord,
    propertyName: string,
    options: { reason: string; message?: string }
  ): Promise<void> {
    const recipient = this.config.staffNotificationEmail;
    if (!recipient) {
      this.logger.warn("staff_notification_email_not_configured", {
        template: "staff_cancellation_request",
        reservationPublicId: session.reservationPublicId,
      });
      return;
    }

    const input: EmailTemplateInput = {
      ...buildTemplateInput(session, propertyName, this.client),
      cancellationReason: options.reason,
      ...(options.message ? { guestMessage: options.message } : {}),
    };
    const { subject, html, text } = renderStaffCancellationRequestEmail(input);
    await this.send(recipient, subject, html, text, {
      template: "staff_cancellation_request",
      reservationPublicId: session.reservationPublicId,
      bookingSessionId: session.id,
    });
  }

  /** Guest-facing bank details and hold deadline for a manual deposit booking. */
  async sendDepositInstructions(
    session: BookingSessionRecord,
    propertyName: string,
    bankInfo: EmailTemplateInput["bankInfo"],
    depositUploadUrl?: string
  ): Promise<void> {
    if (!session.guest?.email) return;
    const input: EmailTemplateInput = {
      ...buildTemplateInput(session, propertyName, this.client),
      ...(bankInfo ? { bankInfo } : {}),
      ...(depositUploadUrl ? { depositUploadUrl } : {}),
    };
    const { subject, html, text } = renderDepositInstructionsEmail(input);
    await this.send(session.guest.email, subject, html, text, {
      template: "deposit_instructions",
      reservationPublicId: session.reservationPublicId,
      bookingSessionId: session.id,
    });
  }

  /** One-off reminder when a deposit hold is two thirds through with no receipt. */
  async sendDepositReminder(
    session: BookingSessionRecord,
    propertyName: string,
    options: {
      bankInfo: EmailTemplateInput["bankInfo"];
      depositUploadUrl?: string;
      whatsappUrl?: string;
      holdExpiresAt?: string;
    }
  ): Promise<void> {
    if (!session.guest?.email) return;
    const input: EmailTemplateInput = {
      ...buildTemplateInput(session, propertyName, this.client),
      ...(options.bankInfo ? { bankInfo: options.bankInfo } : {}),
      ...(options.depositUploadUrl ? { depositUploadUrl: options.depositUploadUrl } : {}),
      ...(options.whatsappUrl ? { whatsappUrl: options.whatsappUrl } : {}),
      ...(options.holdExpiresAt ? { holdExpiresAt: options.holdExpiresAt } : {}),
    };
    const { subject, html, text } = renderDepositReminderEmail(input);
    await this.send(session.guest.email, subject, html, text, {
      template: "deposit_reminder",
      reservationPublicId: session.reservationPublicId,
      bookingSessionId: session.id,
    });
  }

  /** Guest-facing confirmation once staff verify the transfer. */
  async sendDepositConfirmed(session: BookingSessionRecord, propertyName: string): Promise<void> {
    if (!session.guest?.email) return;
    const { subject, html, text } = renderDepositConfirmedEmail(buildTemplateInput(session, propertyName, this.client));
    await this.send(session.guest.email, subject, html, text, {
      template: "deposit_confirmed",
      reservationPublicId: session.reservationPublicId,
      bookingSessionId: session.id,
    });
  }

  /** Guest-facing notice when staff reject a manual deposit (no matching transfer found). */
  async sendDepositRejected(session: BookingSessionRecord, propertyName: string): Promise<void> {
    if (!session.guest?.email) return;
    const { subject, html, text } = renderDepositRejectedEmail(buildTemplateInput(session, propertyName, this.client));
    await this.send(session.guest.email, subject, html, text, {
      template: "deposit_rejected",
      reservationPublicId: session.reservationPublicId,
      bookingSessionId: session.id,
    });
  }

  /**
   * Staff-facing review request carrying the signed confirm/reject links.
   * Skipped with a warning when no staff address is configured — the guest's
   * booking must not fail because an internal address is missing.
   */
  async sendStaffDepositReview(
    session: BookingSessionRecord,
    propertyName: string,
    options: {
      confirmUrl: string;
      rejectUrl: string;
      bankInfo?: EmailTemplateInput["bankInfo"];
      receiptUrl?: string;
    }
  ): Promise<void> {
    const recipient = this.config.staffNotificationEmail;
    if (!recipient) {
      this.logger.warn("staff_notification_email_not_configured", {
        template: "staff_deposit_review",
        reservationPublicId: session.reservationPublicId,
      });
      return;
    }

    const input: EmailTemplateInput = {
      ...buildTemplateInput(session, propertyName, this.client),
      depositConfirmUrl: options.confirmUrl,
      depositRejectUrl: options.rejectUrl,
      ...(options.bankInfo ? { bankInfo: options.bankInfo } : {}),
      ...(options.receiptUrl ? { depositReceiptUrl: options.receiptUrl } : {}),
    };
    const { subject, html, text } = renderStaffDepositReviewEmail(input);
    await this.send(recipient, subject, html, text, {
      template: "staff_deposit_review",
      reservationPublicId: session.reservationPublicId,
      bookingSessionId: session.id,
    });
  }

  async sendCancelled(session: BookingSessionRecord, propertyName: string): Promise<void> {
    if (!session.guest?.email) return;
    const input = buildTemplateInput(session, propertyName, this.client);
    const { subject, html, text } = renderCancelledEmail(input);
    await this.send(session.guest.email, subject, html, text, {
      template: "cancelled",
      reservationPublicId: session.reservationPublicId,
      bookingSessionId: session.id,
    });
  }

  async sendDepositHandoff(
    guestEmail: string,
    guestFirstName: string,
    language: BookingLanguage,
    propertyName: string,
    arrivalDate: string,
    departureDate: string,
    guests: number
  ): Promise<void> {
    const input: EmailTemplateInput = {
      client: this.client,
      language,
      guestFirstName,
      guestEmail,
      reservationPublicId: "",
      propertyName,
      arrivalDate,
      departureDate,
      guests,
      contactWhatsApp: this.config.contactWhatsAppUrl ?? this.client.email.defaultContactWhatsAppUrl,
      contactEmail: this.config.contactEmail ?? this.client.email.defaultContactEmail,
    };
    const { subject, html, text } = renderDepositHandoffEmail(input);
    await this.send(guestEmail, subject, html, text, {
      template: "deposit_handoff",
      language,
    });
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function buildTemplateInput(
  session: BookingSessionRecord,
  propertyName: string,
  client: ClientConfig
): EmailTemplateInput {
  return {
    client: clientWithPaymentCopy(client, session.paymentMethod),
    language: session.language,
    guestFirstName: session.guest?.firstName ?? "",
    guestEmail: session.guest?.email ?? "",
    ...(session.guest?.phone ? { guestPhone: session.guest.phone } : {}),
    reservationPublicId: session.reservationPublicId,
    propertyName,
    arrivalDate: session.arrivalDate,
    departureDate: session.departureDate,
    guests: session.guests,
    currency: session.currency,
    totalAmountCents: session.totalAmountCents,
    holdExpiresAt: session.expiresAt,
    hasPortalAccess: Boolean(session.portalPasswordHash),
  };
}

const paymentCopyCache = new WeakMap<ClientConfig, Map<PaymentProvider | "manual_deposit", ClientConfig>>();

/**
 * The client as its emails should read for a booking paid through `method`:
 * its own copy, with the lines of `email.providerStrings[method]` in place of
 * the ones written for another provider (Kalawala's copy names PayPal; its
 * Tilopay bookings say "card payment", its deposits SINPE or transfer). Unchanged for a method with none.
 */
export function clientWithPaymentCopy(client: ClientConfig, method: string | undefined): ClientConfig {
  if (method !== "paypal" && method !== "tilopay" && method !== "manual_deposit") return client;
  const overrides = client.email.providerStrings?.[method];
  if (!overrides) return client;

  let byMethod = paymentCopyCache.get(client);
  const cached = byMethod?.get(method);
  if (cached) return cached;

  const strings = { ...client.email.strings } as Record<string, EmailStrings[keyof EmailStrings]>;
  for (const [language, lines] of Object.entries(overrides) as Array<[keyof EmailStrings, ProviderEmailStrings]>) {
    const base = client.email.strings[language];
    if (!base || !lines) continue;
    strings[language] = {
      ...base,
      ...(lines.paypalOrderId ? { paypalOrderId: lines.paypalOrderId } : {}),
      ...(lines.paypalCaptureId ? { paypalCaptureId: lines.paypalCaptureId } : {}),
      holdCreated: { ...base.holdCreated, ...lines.holdCreated },
      paymentPending: { ...base.paymentPending, ...lines.paymentPending },
      guestCancelled: { ...base.guestCancelled, ...lines.guestCancelled },
      staffCancelled: { ...base.staffCancelled, ...lines.staffCancelled },
    };
  }
  const withCopy: ClientConfig = {
    ...client,
    email: { ...client.email, strings: strings as EmailStrings },
  };
  if (!byMethod) {
    byMethod = new Map();
    paymentCopyCache.set(client, byMethod);
  }
  byMethod.set(method, withCopy);
  return withCopy;
}

// ─── Factory ──────────────────────────────────────────────────────────────────

export function createEmailClient(
  config: EmailConfig,
  logger: ObservabilityLogger,
  client: ClientConfig = defaultClient
): EmailClient {
  return new EmailClient(config, logger, client);
}
