/**
 * One reminder email per manual-deposit booking that has no receipt yet.
 *
 * In the 90 days to 2026-12-16, 81 guests chose the bank deposit and never
 * uploaded a receipt; 11 of them had paid anyway and sent proof by chat, and
 * the rest let the hold lapse. So once two thirds of the hold has passed, the
 * guest gets the bank details again, the upload link and a WhatsApp link with
 * the reservation ID already typed in.
 *
 * Runs inside the hold expiry worker after the expiry sweep. Best-effort: a
 * failure here is logged and never affects expiry.
 */

import { clientFor } from "./clients";
import type { ClientConfig } from "./clients/types";
import type { BookingSessionRepository } from "./bookingSessions";
import type { HoldRepository } from "./holds";
import { createEmailClient } from "./email";
import { catalogFor, type PropertyCatalogRepository } from "./propertyCatalogStore";
import { issueSignedToken } from "./signedTokens";
import type { BookingApiConfig, ObservabilityLogger } from "./types";

/** Long enough to outlive any deposit hold, like the token in the first email. */
const REMINDER_ACCESS_TOKEN_TTL_SECONDS = 24 * 60 * 60;

export interface DepositReminderResult {
  candidates: number;
  sent: number;
  failed: number;
}

export interface DepositReminderDependencies {
  client?: ClientConfig;
  propertyCatalog?: PropertyCatalogRepository;
  holds: HoldRepository;
  bookingSessions: BookingSessionRepository;
  logger: ObservabilityLogger;
  emailConfig?: BookingApiConfig["email"];
  /** Signs the deposit access token in the upload link. */
  portalSessionSecret?: string;
  /** BOOKING_PAGE_BASE_URL; falls back to the client's siteOrigin. */
  bookingPageBaseUrl?: string;
  now?: () => string;
}

/** wa.me link with the reservation ID prefilled, or undefined if the client has none. */
export function depositReminderWhatsappUrl(baseUrl: string | undefined, reservationPublicId: string, language: string): string | undefined {
  if (!baseUrl) return undefined;
  const message =
    language === "es"
      ? `Hola, adjunto el comprobante del depósito de la reserva ${reservationPublicId}.`
      : `Hi, here is the deposit receipt for reservation ${reservationPublicId}.`;
  return `${baseUrl}${baseUrl.includes("?") ? "&" : "?"}text=${encodeURIComponent(message)}`;
}

export async function processDepositReminders(deps: DepositReminderDependencies): Promise<DepositReminderResult> {
  const { holds, bookingSessions, logger } = deps;
  const client = clientFor(deps);
  const now = deps.now?.() ?? new Date().toISOString();
  const result: DepositReminderResult = { candidates: 0, sent: 0, failed: 0 };

  if (!deps.emailConfig) {
    return result;
  }

  const due = await holds.listDepositHoldsDueReminder(now);
  result.candidates = due.length;
  if (due.length === 0) {
    return result;
  }

  const origin = (deps.bookingPageBaseUrl?.trim() || client.links.siteOrigin || "").replace(/\/+$/, "");
  const emailClient = createEmailClient(deps.emailConfig, logger, client);

  for (const hold of due) {
    try {
      const session = await bookingSessions.getById(hold.bookingSessionId);
      // The RDS query already applies these; the in-memory repo cannot.
      if (
        !session ||
        session.status !== "hold_active" ||
        session.paymentMethod !== "manual_deposit" ||
        session.depositReceiptS3Key ||
        !session.guest?.email
      ) {
        continue;
      }

      // Claim first: a reminder that fails to send is not retried, but one is
      // never sent twice.
      if (!(await bookingSessions.claimDepositReminder(session.id))) {
        continue;
      }

      let depositUploadUrl: string | undefined;
      if (origin && deps.portalSessionSecret) {
        const token = issueSignedToken(
          {
            bookingSessionId: session.id,
            reservationPublicId: session.reservationPublicId,
            purpose: "deposit_access",
            ttlSeconds: REMINDER_ACCESS_TOKEN_TTL_SECONDS,
          },
          deps.portalSessionSecret,
          undefined,
          client.tokens
        );
        const params = new URLSearchParams({ bookingSessionId: session.id, depositAccessToken: token });
        depositUploadUrl = `${origin}${client.links.bookPath(session.language)}?${params.toString()}`;
      }

      const property = catalogFor(deps).propertiesById.get(session.propertyId ?? "");
      await emailClient.sendDepositReminder(session, property?.name ?? session.propertyId ?? "", {
        bankInfo: client.deposit?.bankInfoFor(property),
        ...(depositUploadUrl ? { depositUploadUrl } : {}),
        whatsappUrl: depositReminderWhatsappUrl(
          deps.emailConfig.contactWhatsAppUrl || client.email.defaultContactWhatsAppUrl,
          session.reservationPublicId,
          session.language
        ),
      });
      result.sent += 1;
      logger.info("deposit_reminder_sent", {
        bookingSessionId: session.id,
        reservationPublicId: session.reservationPublicId,
        holdExpiresAt: hold.expiresAt,
      });
    } catch (error) {
      result.failed += 1;
      logger.error("deposit_reminder_failed", {
        holdId: hold.id,
        bookingSessionId: hold.bookingSessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return result;
}
