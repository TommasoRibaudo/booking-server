import { clientFor, defaultClient } from "./clients";
import type { DepositBankInfo } from "./clients/types";
import { BookingLanguage } from "./bookingSessions";
import { createEmailClient } from "./email";
import { ApiError } from "./http/errors";
import { jsonResponse } from "./http/response";
import type { BookingProperty } from "./propertyCatalog";
import { ApiResponse, BookingApiConfig, HeadersMap, RouteObservability } from "./types";
import { catalogFor } from "./propertyCatalogStore";

export interface DepositHandoffQuery {
  language: BookingLanguage;
  quoteId?: string;
  propertyId?: string;
}

export interface DepositHandoffEventRequest {
  quoteId: string;
  propertyId: string;
  language: BookingLanguage;
  contactMethod: string;
  analyticsConsent: boolean;
}

// Bank, SINPE and contact details are per client: see clients/<id>/index.ts.
export type { BankAccount, DepositBankInfo } from "./clients/types";

/** Kalawala's bank details for a property. Kept for existing callers and tests. */
export function buildBankInfo(property: BookingProperty | undefined): DepositBankInfo {
  return defaultClient.deposit.bankInfoFor(property);
}

export async function handleManualDepositHandoff(
  query: DepositHandoffQuery,
  config: BookingApiConfig,
  responseHeaders: HeadersMap,
  observability: RouteObservability
): Promise<ApiResponse> {
  const bookingContext = await buildBookingContext(query, config);
  const property = query.propertyId ? catalogFor(config).propertiesById.get(query.propertyId) : undefined;
  const bankInfo = clientFor(config).deposit.bankInfoFor(property);

  observability.logger.info("manual_deposit_handoff_instructions_served", {
    language: query.language,
    quoteId: query.quoteId,
    propertyId: query.propertyId,
    hasBookingContext: Boolean(bookingContext),
    bankAccountHolder: bankInfo.bankAccount.accountHolder,
  });

  return jsonResponse(
    200,
    {
      language: query.language,
      status: "manual_deposit_handoff",
      isBookingConfirmed: false,
      doesCreateHold: false,
      messageKey: "deposit.handoffIntro",
      instructions: {
        titleKey: "deposit.title",
        bodyKeys: [
          "deposit.bankTransferInstructions",
          "deposit.uploadReceiptNote",
          "deposit.staffWillConfirm",
          "deposit.contactUs",
        ],
        contactMethods: clientFor(config).deposit.contactMethods,
      },
      bankInfo,
      ...(bookingContext ? { bookingContext } : {}),
    },
    responseHeaders
  );
}

export async function handleManualDepositHandoffEvent(
  event: DepositHandoffEventRequest,
  config: BookingApiConfig,
  responseHeaders: HeadersMap,
  observability: RouteObservability
): Promise<ApiResponse> {
  const contactMethod = clientFor(config).deposit.contactMethods.find((method) => method.type === event.contactMethod);
  if (!contactMethod) {
    throw new ApiError(400, "unsupported_contact_method", "Manual deposit contact method is not supported.", {
      fieldErrors: {
        contactMethod: ["unsupported_contact_method"],
      },
    });
  }

  const bookingContext = await buildBookingContext({ quoteId: event.quoteId, propertyId: event.propertyId, language: event.language }, config);
  const eventName = "manual_deposit_handoff_clicked";

  observability.logger.info(event.analyticsConsent ? eventName : "manual_deposit_handoff_clicked_no_analytics_consent", {
    eventName,
    analyticsConsent: event.analyticsConsent,
    language: event.language,
    quoteId: event.quoteId,
    propertyId: event.propertyId,
    contactMethod: contactMethod.type,
    staffNotificationChannel: "existing_contact_link",
    hasBookingContext: Boolean(bookingContext),
  });

  // Send deposit handoff email — non-fatal
  if (bookingContext) {
    try {
      const repository = config.bookingSessions;
  if (!repository) {
    throw new ApiError(503, "database_unavailable", "Booking storage is not configured.", { retryable: true });
  }
      const session = event.quoteId ? await repository.getByQuoteId(event.quoteId) : undefined;
      const guestEmail = session?.guest?.email;
      const guestFirstName = session?.guest?.firstName ?? "";
      if (guestEmail) {
        const property = event.propertyId ? catalogFor(config).propertiesById.get(event.propertyId) : undefined;
        const emailClient = createEmailClient(config.email, observability.logger, clientFor(config));
        await emailClient.sendDepositHandoff(
          guestEmail,
          guestFirstName,
          event.language,
          property?.name ?? "",
          session?.arrivalDate ?? "",
          session?.departureDate ?? "",
          session?.guests ?? 0
        );
      }
    } catch (emailError) {
      observability.logger.error("deposit_handoff_email_failed", {
        error: emailError instanceof Error ? emailError.message : String(emailError),
        quoteId: event.quoteId,
      });
    }
  }

  return jsonResponse(
    200,
    {
      recorded: true,
      status: "manual_deposit_handoff",
      isBookingConfirmed: false,
      doesCreateHold: false,
      messageKey: "deposit.contactEventRecorded",
    },
    responseHeaders
  );
}

async function buildBookingContext(query: DepositHandoffQuery, config: BookingApiConfig) {
  const repository = config.bookingSessions;
  if (!repository) {
    throw new ApiError(503, "database_unavailable", "Booking storage is not configured.", { retryable: true });
  }
  const session = query.quoteId ? await repository.getByQuoteId(query.quoteId) : undefined;
  const property = query.propertyId ? catalogFor(config).propertiesById.get(query.propertyId) : undefined;

  if (query.propertyId && !property) {
    throw new ApiError(404, "deposit_context_not_found", "Manual deposit context was not found.");
  }

  if (session && property && !session.quotedProperties.some((quoted) => quoted.propertyId === property.propertyId)) {
    throw new ApiError(404, "deposit_context_not_found", "Manual deposit context was not found.");
  }

  if (!query.quoteId && !property) {
    return undefined;
  }

  return {
    ...(query.quoteId ? { quoteId: query.quoteId } : {}),
    ...(property
      ? {
          property: {
            propertyId: property.propertyId,
            slug: property.slug,
            listingUrl: clientFor(config).links.listingPath(property.slug, query.language),
            name: property.name,
          },
        }
      : {}),
    ...(session
      ? {
          arrivalDate: session.arrivalDate,
          departureDate: session.departureDate,
          guests: session.guests,
        }
      : {}),
  };
}
