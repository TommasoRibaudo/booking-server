/**
 * emailTemplates.ts
 *
 * Bilingual (EN/ES) email templates for each booking state transition.
 * Each template returns { subject, html, text } ready for SES SendEmail.
 *
 * Templates are intentionally plain HTML — no external dependencies.
 */

import type { BookingLanguage } from "./bookingSessions";
import { defaultClient } from "./clients";
import { kalawalaEmailStrings } from "./clients/kalawala/emailStrings";
import type { ClientBrand, ClientConfig } from "./clients/types";

export interface EmailTemplateInput {
  /** Whose copy and brand to render with. Unset means Kalawala. */
  client?: ClientConfig;
  language: BookingLanguage;
  guestFirstName: string;
  guestEmail: string;
  /** Shown to staff on the deposit review email so they can reach the guest directly. */
  guestPhone?: string;
  reservationPublicId: string;
  propertyName: string;
  arrivalDate: string;
  departureDate: string;
  guests: number;
  currency?: string;
  totalAmountCents?: number;
  holdExpiresAt?: string;
  paypalOrderId?: string;
  /** Link back to the booking page with this hold resumed, so the guest can approve the PayPal payment. */
  paypalResumeUrl?: string;
  paypalCaptureId?: string;
  confirmedAt?: string;
  cancellationReason?: string;
  /**
   * Whether a refund is owed for a cancellation. Defaults to true when a capture
   * id is present; set false for cancellations inside the no-refund window, and
   * true for a SINPE or bank-transfer booking, which has no capture id.
   */
  refundExpected?: boolean;
  /** Manual deposit flow — SINPE and bank account details shown to the guest. */
  bankInfo?: {
    sinpePhone: string;
    sinpeName: string;
    bankAccount: { accountHolder: string; colonesIban: string; dolaresIban: string };
  };
  /** Where the guest uploads their transfer receipt. */
  depositUploadUrl?: string;
  /** WhatsApp link (with a prefilled message) for sending the receipt in the deposit reminder. */
  whatsappUrl?: string;
  /** Presigned link to an uploaded receipt, for the staff review email. */
  depositReceiptUrl?: string;
  /** Signed one-click staff links. */
  depositConfirmUrl?: string;
  depositRejectUrl?: string;
  /** Override default WhatsApp contact URL (falls back to config/env default) */
  contactWhatsApp?: string;
  /** Override default contact email address (falls back to config/env default) */
  contactEmail?: string;
  /**
   * False when the guest set no portal password at checkout: the line telling
   * them to sign in with it is left out. Unset means they have one.
   */
  hasPortalAccess?: boolean;
  /** Free-text guest message — portal help/cancellation requests. HTML-escaped by the renderer, not the caller. */
  guestMessage?: string;
  /** Optional category the guest picked for a help request (e.g. "general", "maintenance"). */
  helpRequestType?: string;
}

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

/** Kalawala's copy, kept under the old name for existing callers. */
export const strings = kalawalaEmailStrings;

// ─── Shared layout ────────────────────────────────────────────────────────────

/**
 * Escapes a value before it goes into an HTML email body or attribute.
 *
 * Anything a guest typed is hostile here: first name, email, cancellation
 * reason and messages all reach staff inboxes, and the staff deposit email
 * prints the guest's name right above the link that confirms a booking.
 * detailsTable escapes every value it is given, so rows carry plain text.
 */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatAmount(cents: number, currency: string): string {
  return `${currency} ${(cents / 100).toFixed(2)}`;
}

function formatDate(isoDate: string): string {
  // isoDate may be YYYY-MM-DD or full ISO timestamp
  return isoDate.slice(0, 10);
}

/**
 * `language` flips the label column's padding for Hebrew (the only RTL
 * locale here) so the label still sits on the reading-start side of the
 * row rather than visually swapping with the value column.
 */
function detailsTable(rows: Array<[string, string]>, language: string): string {
  const isRtl = language === "he";
  const labelPadding = isRtl ? "padding:4px 0 4px 12px" : "padding:4px 12px 4px 0";
  const rowsHtml = rows
    .map(([label, value]) => `<tr><td style="${labelPadding};color:#555;white-space:nowrap">${label}</td><td style="padding:4px 0;color:#171717;font-weight:600">${escapeHtml(value)}</td></tr>`)
    .join("\n");
  return `<table dir="${isRtl ? "rtl" : "ltr"}" style="border-collapse:collapse;margin:16px 0">${rowsHtml}</table>`;
}

function detailsText(rows: Array<[string, string]>): string {
  return rows.map(([label, value]) => `${label}: ${value}`).join("\n");
}

function layout(body: string, footer: string, language: string, brand: ClientBrand): string {
  const dir = language === "he" ? "rtl" : "ltr";
  return `<!DOCTYPE html>
<html lang="${language}" dir="${dir}">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:${brand.emailFontFamily}">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f5;padding:32px 0">
<tr><td align="center">
<table width="600" cellpadding="0" cellspacing="0" dir="${dir}" style="background:#ffffff;border-radius:8px;overflow:hidden;max-width:600px;width:100%">
  <tr><td style="background:${brand.primaryColor};padding:24px 32px">
    <span style="color:#ffffff;font-size:22px;font-weight:700;letter-spacing:1px">${brand.name}</span>
  </td></tr>
  <tr><td style="padding:32px;color:#171717;font-size:15px;line-height:1.6;text-align:${dir === "rtl" ? "right" : "left"}">
    ${body}
  </td></tr>
  <tr><td style="background:#f0f0f0;padding:16px 32px;color:#888;font-size:12px;text-align:center">
    ${footer}
  </td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;
}

// ─── Template: hold_created ───────────────────────────────────────────────────

export function renderHoldCreatedEmail(input: EmailTemplateInput): RenderedEmail {
  const c = input.client ?? defaultClient;
  const s = c.email.strings[input.language];
  const t = s.holdCreated;

  const rows: Array<[string, string]> = [
    [s.reservationId, input.reservationPublicId],
    [s.property, input.propertyName],
    [s.arrival, formatDate(input.arrivalDate)],
    [s.departure, formatDate(input.departureDate)],
    [s.guests, String(input.guests)],
    ...(input.totalAmountCents !== undefined && input.currency
      ? [[s.totalAmount, formatAmount(input.totalAmountCents, input.currency)] as [string, string]]
      : []),
    ...(input.holdExpiresAt
      ? [[s.holdExpires, formatDate(input.holdExpiresAt)] as [string, string]]
      : []),
  ];

  const html = layout(
    `<p>${s.greeting(escapeHtml(input.guestFirstName))}</p>
<p>${t.intro}</p>
${detailsTable(rows, input.language)}
<p style="color:${c.brand.accentColor};font-weight:600">${t.cta}</p>
<p style="color:#888;font-size:13px">${t.warning}</p>`,
    s.footer,
    input.language,
    c.brand
  );

  const text = [
    s.greeting(input.guestFirstName),
    "",
    t.intro,
    "",
    detailsText(rows),
    "",
    t.cta,
    "",
    t.warning,
    "",
    s.footer,
  ].join("\n");

  return { subject: t.subject(input.reservationPublicId), html, text };
}

// ─── Template: payment_pending ────────────────────────────────────────────────

export function renderPaymentPendingEmail(input: EmailTemplateInput): RenderedEmail {
  const c = input.client ?? defaultClient;
  const s = c.email.strings[input.language];
  const t = s.paymentPending;

  const rows: Array<[string, string]> = [
    [s.reservationId, input.reservationPublicId],
    [s.property, input.propertyName],
    [s.arrival, formatDate(input.arrivalDate)],
    [s.departure, formatDate(input.departureDate)],
    [s.guests, String(input.guests)],
    ...(input.totalAmountCents !== undefined && input.currency
      ? [[s.totalAmount, formatAmount(input.totalAmountCents, input.currency)] as [string, string]]
      : []),
    ...(input.paypalOrderId
      ? [[s.paypalOrderId, input.paypalOrderId] as [string, string]]
      : []),
    ...(input.holdExpiresAt
      ? [[s.holdExpires, formatDate(input.holdExpiresAt)] as [string, string]]
      : []),
  ];

  const cta = input.paypalResumeUrl
    ? `<a href="${escapeHtml(input.paypalResumeUrl)}" style="color:${c.brand.accentColor};font-weight:600">${t.cta}</a>`
    : t.cta;

  const html = layout(
    `<p>${s.greeting(escapeHtml(input.guestFirstName))}</p>
<p>${t.intro}</p>
${detailsTable(rows, input.language)}
<p style="color:${c.brand.accentColor};font-weight:600">${cta}</p>
<p style="color:#888;font-size:13px">${t.warning}</p>`,
    s.footer,
    input.language,
    c.brand
  );

  const text = [
    s.greeting(input.guestFirstName),
    "",
    t.intro,
    "",
    detailsText(rows),
    "",
    input.paypalResumeUrl ? `${t.cta}: ${input.paypalResumeUrl}` : t.cta,
    "",
    t.warning,
    "",
    s.footer,
  ].join("\n");

  return { subject: t.subject(input.reservationPublicId), html, text };
}

// ─── Template: booking_confirmed ─────────────────────────────────────────────

export function renderBookingConfirmedEmail(input: EmailTemplateInput): RenderedEmail {
  const c = input.client ?? defaultClient;
  const s = c.email.strings[input.language];
  const t = s.confirmed;
  const portalLine = input.hasPortalAccess === false ? undefined : t.cta;

  const rows: Array<[string, string]> = [
    [s.reservationId, input.reservationPublicId],
    [s.property, input.propertyName],
    [s.arrival, formatDate(input.arrivalDate)],
    [s.departure, formatDate(input.departureDate)],
    [s.guests, String(input.guests)],
    ...(input.totalAmountCents !== undefined && input.currency
      ? [[s.totalAmount, formatAmount(input.totalAmountCents, input.currency)] as [string, string]]
      : []),
    ...(input.paypalCaptureId
      ? [[s.paypalCaptureId, input.paypalCaptureId] as [string, string]]
      : []),
    ...(input.confirmedAt
      ? [[s.confirmedAt, formatDate(input.confirmedAt)] as [string, string]]
      : []),
  ];

  const html = layout(
    `<p>${s.greeting(escapeHtml(input.guestFirstName))}</p>
<p>${t.intro}</p>
${detailsTable(rows, input.language)}
${portalLine ? `<p style="color:${c.brand.accentColor};font-weight:600">${portalLine}</p>\n` : ""}<p style="color:#888;font-size:13px">${t.note}</p>`,
    s.footer,
    input.language,
    c.brand
  );

  const text = [
    s.greeting(input.guestFirstName),
    "",
    t.intro,
    "",
    detailsText(rows),
    "",
    ...(portalLine ? [portalLine, ""] : []),
    t.note,
    "",
    s.footer,
  ].join("\n");

  return { subject: t.subject(input.reservationPublicId), html, text };
}

// ─── Template: cancelled / hold_expired ──────────────────────────────────────

export function renderCancelledEmail(input: EmailTemplateInput): RenderedEmail {
  const c = input.client ?? defaultClient;
  const s = c.email.strings[input.language];
  const t = s.cancelled;

  const rows: Array<[string, string]> = [
    [s.reservationId, input.reservationPublicId],
    [s.property, input.propertyName],
    [s.arrival, formatDate(input.arrivalDate)],
    [s.departure, formatDate(input.departureDate)],
  ];

  const html = layout(
    `<p>${s.greeting(escapeHtml(input.guestFirstName))}</p>
<p>${t.intro}</p>
${detailsTable(rows, input.language)}
<p style="color:${c.brand.accentColor};font-weight:600">${t.cta}</p>
<p style="color:#888;font-size:13px">${t.note}</p>`,
    s.footer,
    input.language,
    c.brand
  );

  const text = [
    s.greeting(input.guestFirstName),
    "",
    t.intro,
    "",
    detailsText(rows),
    "",
    t.cta,
    "",
    t.note,
    "",
    s.footer,
  ].join("\n");

  return { subject: t.subject(input.reservationPublicId), html, text };
}

// ─── Template: deposit_instructions ──────────────────────────────────────────

/**
 * Guest-facing, sent when a deposit hold is created.
 *
 * Replaces renderDepositHandoffEmail for the new flow — that one told the guest
 * to contact us to check availability, which is no longer true now that the
 * dates are actually held.
 */
/**
 * Sent once, when two thirds of a deposit hold has passed and no receipt has
 * been uploaded. Same bank details and upload link as the instructions email,
 * plus a WhatsApp option, because many guests pay and then only send the
 * receipt by chat.
 */
export function renderDepositReminderEmail(input: EmailTemplateInput): RenderedEmail {
  const c = input.client ?? defaultClient;
  const s = c.email.strings[input.language];
  const t = s.depositReminder;
  const instructions = s.depositInstructions;
  const bank = input.bankInfo;

  const rows: Array<[string, string]> = [
    [s.reservationId, input.reservationPublicId],
    [s.property, input.propertyName],
    [s.arrival, formatDate(input.arrivalDate)],
    [s.departure, formatDate(input.departureDate)],
    ...(input.totalAmountCents !== undefined && input.currency
      ? ([[s.totalAmount, formatAmount(input.totalAmountCents, input.currency)]] as Array<[string, string]>)
      : []),
    ...(input.holdExpiresAt ? ([[s.holdExpires, input.holdExpiresAt]] as Array<[string, string]>) : []),
  ];

  const bankRows: Array<[string, string]> = bank
    ? [
        [s.sinpe, `${bank.sinpePhone} · ${bank.sinpeName}`],
        [s.accountHolder, bank.bankAccount.accountHolder],
        [s.colones, bank.bankAccount.colonesIban],
        [s.dolares, bank.bankAccount.dolaresIban],
      ]
    : [];

  const links = [
    ...(input.depositUploadUrl
      ? [`<a href="${escapeHtml(input.depositUploadUrl)}" style="color:${c.brand.accentColor};font-weight:700">${instructions.uploadCta}</a>`]
      : []),
    ...(input.whatsappUrl
      ? [`<a href="${escapeHtml(input.whatsappUrl)}" style="color:${c.brand.accentColor};font-weight:700">${t.whatsappCta}</a>`]
      : []),
  ];

  const html = layout(
    `<p>${s.greeting(escapeHtml(input.guestFirstName))}</p>
<p>${t.intro}</p>
${links.length > 0 ? `<p>${links.join(" &nbsp;·&nbsp; ")}</p>` : ""}
${detailsTable(rows, input.language)}
${bankRows.length > 0 ? detailsTable(bankRows, input.language) : ""}
<p style="color:#b03a2e;font-weight:600">${instructions.warning}</p>`,
    s.footer,
    input.language,
    c.brand
  );

  const text = [
    s.greeting(input.guestFirstName),
    "",
    t.intro,
    "",
    ...(input.depositUploadUrl ? [`${instructions.uploadCta}: ${input.depositUploadUrl}`] : []),
    ...(input.whatsappUrl ? [`${t.whatsappCta}: ${input.whatsappUrl}`] : []),
    "",
    detailsText(rows),
    "",
    ...(bankRows.length > 0 ? [detailsText(bankRows), ""] : []),
    instructions.warning,
    "",
    s.footer,
  ].join("\n");

  return { subject: t.subject(input.reservationPublicId), html, text };
}

export function renderDepositInstructionsEmail(input: EmailTemplateInput): RenderedEmail {
  const c = input.client ?? defaultClient;
  const s = c.email.strings[input.language];
  const t = s.depositInstructions;
  const bank = input.bankInfo;

  const rows: Array<[string, string]> = [
    [s.reservationId, input.reservationPublicId],
    [s.property, input.propertyName],
    [s.arrival, formatDate(input.arrivalDate)],
    [s.departure, formatDate(input.departureDate)],
    [s.guests, String(input.guests)],
    ...(input.totalAmountCents !== undefined && input.currency
      ? ([[s.totalAmount, formatAmount(input.totalAmountCents, input.currency)]] as Array<[string, string]>)
      : []),
    ...(input.holdExpiresAt ? ([[s.holdExpires, input.holdExpiresAt]] as Array<[string, string]>) : []),
  ];

  const bankRows: Array<[string, string]> = bank
    ? [
        [s.sinpe, `${bank.sinpePhone} · ${bank.sinpeName}`],
        [s.accountHolder, bank.bankAccount.accountHolder],
        [s.colones, bank.bankAccount.colonesIban],
        [s.dolares, bank.bankAccount.dolaresIban],
      ]
    : [];

  const uploadLink = input.depositUploadUrl
    ? `<p><a href="${escapeHtml(input.depositUploadUrl)}" style="color:${c.brand.accentColor};font-weight:700">${t.uploadCta}</a></p>`
    : "";

  const html = layout(
    `<p>${s.greeting(escapeHtml(input.guestFirstName))}</p>
<p>${t.intro}</p>
${detailsTable(rows, input.language)}
${bankRows.length > 0 ? detailsTable(bankRows, input.language) : ""}
<p style="color:#b03a2e;font-weight:600">${t.warning}</p>
${uploadLink}
<p style="color:#888;font-size:13px">${t.note}</p>`,
    s.footer,
    input.language,
    c.brand
  );

  const text = [
    s.greeting(input.guestFirstName),
    "",
    t.intro,
    "",
    detailsText(rows),
    "",
    ...(bankRows.length > 0 ? [detailsText(bankRows), ""] : []),
    t.warning,
    "",
    ...(input.depositUploadUrl ? [`${t.uploadCta}: ${input.depositUploadUrl}`, ""] : []),
    t.note,
    "",
    s.footer,
  ].join("\n");

  return { subject: t.subject(input.reservationPublicId), html, text };
}

// ─── Template: deposit_confirmed ─────────────────────────────────────────────

export function renderDepositConfirmedEmail(input: EmailTemplateInput): RenderedEmail {
  const c = input.client ?? defaultClient;
  const s = c.email.strings[input.language];
  const t = s.depositConfirmed;
  const portalLine = input.hasPortalAccess === false ? undefined : t.portalCta;

  const rows: Array<[string, string]> = [
    [s.reservationId, input.reservationPublicId],
    [s.property, input.propertyName],
    [s.arrival, formatDate(input.arrivalDate)],
    [s.departure, formatDate(input.departureDate)],
    [s.guests, String(input.guests)],
    ...(input.totalAmountCents !== undefined && input.currency
      ? ([[s.totalAmount, formatAmount(input.totalAmountCents, input.currency)]] as Array<[string, string]>)
      : []),
  ];

  const html = layout(
    `<p>${s.greeting(escapeHtml(input.guestFirstName))}</p>
<p>${t.intro}</p>
${detailsTable(rows, input.language)}
${portalLine ? `<p style="color:${c.brand.accentColor};font-weight:600">${portalLine}</p>\n` : ""}<p style="color:#888;font-size:13px">${t.note}</p>`,
    s.footer,
    input.language,
    c.brand
  );

  const text = [s.greeting(input.guestFirstName), "", t.intro, "", detailsText(rows), "", ...(portalLine ? [portalLine, ""] : []), t.note, "", s.footer].join("\n");

  return { subject: t.subject(input.reservationPublicId), html, text };
}

// ─── Template: deposit_rejected ──────────────────────────────────────────────

/**
 * Guest-facing, sent when staff reject a manual deposit (no matching transfer
 * found). Distinct from renderCancelledEmail, which is worded for a hold that
 * simply lapsed with no guest-facing reason to give.
 */
export function renderDepositRejectedEmail(input: EmailTemplateInput): RenderedEmail {
  const c = input.client ?? defaultClient;
  const s = c.email.strings[input.language];
  const t = s.depositRejected;

  const rows: Array<[string, string]> = [
    [s.reservationId, input.reservationPublicId],
    [s.property, input.propertyName],
    [s.arrival, formatDate(input.arrivalDate)],
    [s.departure, formatDate(input.departureDate)],
  ];

  const html = layout(
    `<p>${s.greeting(escapeHtml(input.guestFirstName))}</p>
<p>${t.intro}</p>
${detailsTable(rows, input.language)}
<p style="color:${c.brand.accentColor};font-weight:600">${t.cta}</p>
<p style="color:#888;font-size:13px">${t.note}</p>`,
    s.footer,
    input.language,
    c.brand
  );

  const text = [
    s.greeting(input.guestFirstName),
    "",
    t.intro,
    "",
    detailsText(rows),
    "",
    t.cta,
    "",
    t.note,
    "",
    s.footer,
  ].join("\n");

  return { subject: t.subject(input.reservationPublicId), html, text };
}

// ─── Template: staff_deposit_review ──────────────────────────────────────────

/** Staff-facing. Carries the signed confirm and reject links. */
export function renderStaffDepositReviewEmail(input: EmailTemplateInput): RenderedEmail {
  const c = input.client ?? defaultClient;
  const s = c.email.strings[input.language];
  const t = s.staffDepositReview;

  const rows: Array<[string, string]> = [
    [s.reservationId, input.reservationPublicId],
    [s.property, input.propertyName],
    [s.arrival, formatDate(input.arrivalDate)],
    [s.departure, formatDate(input.departureDate)],
    [s.guests, String(input.guests)],
    ...(input.totalAmountCents !== undefined && input.currency
      ? ([[s.totalAmount, formatAmount(input.totalAmountCents, input.currency)]] as Array<[string, string]>)
      : []),
    ...(input.holdExpiresAt ? ([[s.holdExpires, input.holdExpiresAt]] as Array<[string, string]>) : []),
    [t.guestContact, [input.guestFirstName, input.guestEmail, input.guestPhone].filter(Boolean).join(" · ")],
    [t.receiptLabel, input.depositReceiptUrl ? input.depositReceiptUrl : t.noReceipt],
  ];

  const actions = [
    input.depositConfirmUrl
      ? `<p><a href="${escapeHtml(input.depositConfirmUrl)}" style="color:${c.brand.accentColor};font-weight:700">${t.confirmLabel}</a></p>`
      : "",
    input.depositRejectUrl
      ? `<p><a href="${escapeHtml(input.depositRejectUrl)}" style="color:#b03a2e;font-weight:700">${t.rejectLabel}</a></p>`
      : "",
  ].join("\n");

  const html = layout(
    `<p>${t.intro}</p>
${detailsTable(rows, input.language)}
<p style="font-weight:600">${t.action}</p>
${actions}`,
    s.footer,
    input.language,
    c.brand
  );

  const text = [
    t.intro,
    "",
    detailsText(rows),
    "",
    t.action,
    "",
    ...(input.depositConfirmUrl ? [`${t.confirmLabel}: ${input.depositConfirmUrl}`] : []),
    ...(input.depositRejectUrl ? [`${t.rejectLabel}: ${input.depositRejectUrl}`] : []),
    "",
    s.footer,
  ].join("\n");

  return { subject: t.subject(input.reservationPublicId), html, text };
}

// ─── Template: guest_cancellation ────────────────────────────────────────────

/**
 * Sent to the guest after a self-service cancellation.
 *
 * Distinct from renderCancelledEmail, which is worded for a hold that lapsed
 * before payment ("your hold has expired") and is used by the hold-expiry worker.
 * This one is for a paid booking the guest deliberately cancelled, so it has to
 * say what happens to their money.
 */
export function renderGuestCancellationEmail(input: EmailTemplateInput): RenderedEmail {
  const c = input.client ?? defaultClient;
  const s = c.email.strings[input.language];
  const t = s.guestCancelled;
  const refundExpected = input.refundExpected ?? Boolean(input.paypalCaptureId);

  const rows: Array<[string, string]> = [
    [s.reservationId, input.reservationPublicId],
    [s.property, input.propertyName],
    [s.arrival, formatDate(input.arrivalDate)],
    [s.departure, formatDate(input.departureDate)],
    ...(input.totalAmountCents !== undefined && input.currency
      ? ([[s.totalAmount, formatAmount(input.totalAmountCents, input.currency)]] as Array<[string, string]>)
      : []),
    ...(input.cancellationReason
      ? ([[s.cancellationReason, input.cancellationReason]] as Array<[string, string]>)
      : []),
  ];

  const refundCopy = refundExpected ? t.refundPending : t.noRefund;

  const html = layout(
    `<p>${s.greeting(escapeHtml(input.guestFirstName))}</p>
<p>${t.intro}</p>
${detailsTable(rows, input.language)}
<p style="color:${c.brand.accentColor};font-weight:600">${refundCopy}</p>
<p style="color:#888;font-size:13px">${t.note}</p>`,
    s.footer,
    input.language,
    c.brand
  );

  const text = [
    s.greeting(input.guestFirstName),
    "",
    t.intro,
    "",
    detailsText(rows),
    "",
    refundCopy,
    "",
    t.note,
    "",
    s.footer,
  ].join("\n");

  return { subject: t.subject(input.reservationPublicId), html, text };
}

// ─── Template: staff_cancellation_alert ──────────────────────────────────────

/**
 * Sent to STAFF_NOTIFICATION_EMAIL, not the guest. Refunds are issued by hand,
 * so this carries the PayPal capture ID and the guest's contact details.
 */
export function renderStaffCancellationEmail(input: EmailTemplateInput): RenderedEmail {
  const c = input.client ?? defaultClient;
  const s = c.email.strings[input.language];
  const t = s.staffCancelled;
  const refundExpected = input.refundExpected ?? Boolean(input.paypalCaptureId);

  const rows: Array<[string, string]> = [
    [s.reservationId, input.reservationPublicId],
    [s.property, input.propertyName],
    [s.arrival, formatDate(input.arrivalDate)],
    [s.departure, formatDate(input.departureDate)],
    [s.guests, String(input.guests)],
    ...(input.totalAmountCents !== undefined && input.currency
      ? ([[s.totalAmount, formatAmount(input.totalAmountCents, input.currency)]] as Array<[string, string]>)
      : []),
    ...(input.paypalCaptureId ? ([[s.paypalCaptureId, input.paypalCaptureId]] as Array<[string, string]>) : []),
    ...(input.cancellationReason
      ? ([[s.cancellationReason, input.cancellationReason]] as Array<[string, string]>)
      : []),
    [t.guestContact, `${input.guestFirstName} · ${input.guestEmail}`],
  ];

  const actionCopy = refundExpected ? t.action : t.noRefundAction;

  const html = layout(
    `<p>${t.intro}</p>
${detailsTable(rows, input.language)}
<p style="color:${c.brand.accentColor};font-weight:600">${actionCopy}</p>`,
    s.footer,
    input.language,
    c.brand
  );

  const text = [t.intro, "", detailsText(rows), "", actionCopy, "", s.footer].join("\n");

  return { subject: t.subject(input.reservationPublicId), html, text };
}

// ─── Template: staff_help_request ────────────────────────────────────────────

/**
 * Sent to STAFF_NOTIFICATION_EMAIL — forwards a guest's portal help-request
 * message. `guestMessage` is free text a guest typed, unlike every other
 * field in this template, so it's the one HTML-escaped before interpolation.
 */
export function renderStaffHelpRequestEmail(input: EmailTemplateInput): RenderedEmail {
  const c = input.client ?? defaultClient;
  const s = c.email.strings[input.language];
  const t = s.staffHelpRequest;

  const rows: Array<[string, string]> = [
    [s.reservationId, input.reservationPublicId],
    [s.property, input.propertyName],
    [s.arrival, formatDate(input.arrivalDate)],
    [s.departure, formatDate(input.departureDate)],
    ...(input.helpRequestType ? ([[t.typeLabel, input.helpRequestType]] as Array<[string, string]>) : []),
    [t.guestContact, `${input.guestFirstName} · ${input.guestEmail}`],
  ];

  const message = input.guestMessage ?? "";

  const html = layout(
    `<p>${t.intro}</p>
${detailsTable(rows, input.language)}
<p style="color:#555;margin-bottom:4px">${t.messageLabel}</p>
<p style="white-space:pre-wrap;background:#f5f5f5;border-radius:6px;padding:12px 16px;margin:0">${escapeHtml(message)}</p>`,
    s.footer,
    input.language,
    c.brand
  );

  const text = [t.intro, "", detailsText(rows), "", `${t.messageLabel}:`, message, "", s.footer].join("\n");

  return { subject: t.subject(input.reservationPublicId), html, text };
}

// ─── Template: staff_cancellation_request ────────────────────────────────────

/**
 * Sent to STAFF_NOTIFICATION_EMAIL when a guest asks (via the portal) to
 * cancel a confirmed booking. This is the *request* — nothing is cancelled
 * automatically; staff follow up and, if appropriate, process it by hand
 * (see renderStaffCancellationEmail for the actual-cancellation alert).
 */
export function renderStaffCancellationRequestEmail(input: EmailTemplateInput): RenderedEmail {
  const c = input.client ?? defaultClient;
  const s = c.email.strings[input.language];
  const t = s.staffCancellationRequest;

  const rows: Array<[string, string]> = [
    [s.reservationId, input.reservationPublicId],
    [s.property, input.propertyName],
    [s.arrival, formatDate(input.arrivalDate)],
    [s.departure, formatDate(input.departureDate)],
    ...(input.cancellationReason ? ([[t.reasonLabel, input.cancellationReason]] as Array<[string, string]>) : []),
    [t.guestContact, `${input.guestFirstName} · ${input.guestEmail}`],
  ];

  const message = input.guestMessage ?? "";

  const html = layout(
    `<p>${t.intro}</p>
${detailsTable(rows, input.language)}
${
  message
    ? `<p style="color:#555;margin-bottom:4px">${t.messageLabel}</p>
<p style="white-space:pre-wrap;background:#f5f5f5;border-radius:6px;padding:12px 16px;margin:0 0 16px">${escapeHtml(message)}</p>`
    : ""
}
<p style="color:${c.brand.accentColor};font-weight:600">${t.action}</p>`,
    s.footer,
    input.language,
    c.brand
  );

  const text = [
    t.intro,
    "",
    detailsText(rows),
    ...(message ? ["", `${t.messageLabel}:`, message] : []),
    "",
    t.action,
    "",
    s.footer,
  ].join("\n");

  return { subject: t.subject(input.reservationPublicId), html, text };
}

// ─── Template: manual_deposit_handoff ────────────────────────────────────────

export function renderDepositHandoffEmail(input: EmailTemplateInput): RenderedEmail {
  const c = input.client ?? defaultClient;
  const s = c.email.strings[input.language];
  const t = s.depositHandoff;
  const isRtl = input.language === "he";

  // Callers (EmailClient) are responsible for resolving config/env fallbacks
  // before calling this template. The template itself must not read process.env.
  const contactWhatsApp = input.contactWhatsApp ?? "https://wa.me/contact";
  const contactEmail = input.contactEmail ?? c.email.templateFallbackContactEmail;

  const contextRows: Array<[string, string]> = [
    ...(input.propertyName ? [[s.property, input.propertyName] as [string, string]] : []),
    ...(input.arrivalDate ? [[s.arrival, formatDate(input.arrivalDate)] as [string, string]] : []),
    ...(input.departureDate ? [[s.departure, formatDate(input.departureDate)] as [string, string]] : []),
    ...(input.guests ? [[s.guests, String(input.guests)] as [string, string]] : []),
  ];

  const html = layout(
    `<p>${s.greeting(escapeHtml(input.guestFirstName))}</p>
<p>${t.intro}</p>
${contextRows.length > 0 ? detailsTable(contextRows, input.language) : ""}
<ol style="${isRtl ? "padding-right:20px" : "padding-left:20px"};line-height:1.8">
  <li>${t.step1}</li>
  <li>${t.step2}</li>
  <li>${t.step3}</li>
</ol>
<p style="background:#fff3cd;${isRtl ? "border-right" : "border-left"}:4px solid #FFC107;padding:12px 16px;border-radius:4px;font-size:13px">${t.warning}</p>
<p><strong>${t.contactLabel}:</strong><br>
  WhatsApp: <a href="${contactWhatsApp}" style="color:${c.brand.accentColor}">${contactWhatsApp}</a><br>
  Email: <a href="mailto:${contactEmail}" style="color:${c.brand.accentColor}">${contactEmail}</a>
</p>`,
    s.footer,
    input.language,
    c.brand
  );

  const text = [
    s.greeting(input.guestFirstName),
    "",
    t.intro,
    "",
    ...(contextRows.length > 0 ? [detailsText(contextRows), ""] : []),
    `1. ${t.step1}`,
    `2. ${t.step2}`,
    `3. ${t.step3}`,
    "",
    t.warning,
    "",
    `${t.contactLabel}:`,
    `WhatsApp: ${contactWhatsApp}`,
    `Email: ${contactEmail}`,
    "",
    s.footer,
  ].join("\n");

  return { subject: t.subject, html, text };
}
