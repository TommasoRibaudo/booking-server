import { getHeader } from "./http/request";
import { cardPaymentProvidersFor, clientFor, paymentProvidersFor } from "./clients";
import { jsonResponse } from "./http/response";
import { ApiError } from "./http/errors";
import { Router } from "./http/router";
import { handleCalendarRequest } from "./calendar";
import { handleExchangeRateRequest } from "./exchangeRate";
import { handlePropertyListRequest } from "./propertyList";
import { handlePaymentMethodsRequest } from "./paymentMethods";
import { handlePortalLogin } from "./portalAuth";
import { handlePortalReservation, handlePortalHelpRequest, handlePortalCancellationRequest, handlePortalCancelBooking, handlePortalGuestUpdate } from "./portalPages";
import { handleManualDepositHandoff, handleManualDepositHandoffEvent } from "./depositHandoff";
import { handleDepositReceiptUploadUrl, handleDepositReceiptConfirm } from "./depositReceipt";
import { handleCreatePayPalHold, handleCreateTilopayHold } from "./holds";
import { handleConfirmTilopayPayment, handleCreateTilopayOrder, handleTilopayWebhook } from "./tilopayPayments";
import { handleGetHoldState } from "./holdResume";
import { handleReleaseHold } from "./holdRelease";
import { handleCreateDepositHold } from "./depositHolds";
import { handleStaffDepositReviewPage, handleStaffDepositReviewSubmit } from "./depositConfirm";
import { handleCreatePayPalOrder, handleCapturePayPalOrder } from "./paypalOrders";
import { handlePayPalWebhook } from "./paypalWebhooks";
import { handleAvailabilitySearch } from "./search";
import { conversionContextFromRequest } from "./serverConversions";
import { handleRecordPageview } from "./siteMetrics";
import { handleSmoobuWebhook } from "./smoobuWebhooks";
import { BookingApiConfig, RouteRequest } from "./types";
import {
  assertJsonObject,
  validateBookingSessionPathParams,
  validateBookingSessionRequest,
  validateCalendarRequest,
  validateDepositHoldRequest,
  validateStaffReviewToken,
  validateStaffReviewSubmit,
  validateCancellationRequest,
  validateDepositHandoffEvent,
  validateDepositHandoffQuery,
  validateDepositReceiptUploadUrlRequest,
  validateDepositReceiptConfirmRequest,
  validateGuestUpdateRequest,
  validateHoldRequest,
  validatePayPalCaptureRequest,
  validatePayPalCapturePathRequest,
  validateTilopayConfirmRequest,
  validateTilopayOrderRequest,
  validateMetricsPageviewRequest,
  validatePortalLogin,
  validatePortalMessage,
  validateReservationPublicId,
  validateSearchRequest,
} from "./validation";

export function createRouter(config: BookingApiConfig): Router {
  const router = new Router();
  // A client whose cards go through another provider has no PayPal routes at
  // all: they 404 like any unknown path, so a PayPal call can never run with
  // that client's settings.
  const client = clientFor(config);
  // A client may offer more than one card provider (Kalawala: PayPal and
  // Tilopay); each provider's routes exist only when the client has it.
  const providers = paymentProvidersFor(client);
  const cardProviders = cardPaymentProvidersFor(client);
  const usesPayPal = providers.includes("paypal");
  // New PayPal payments also need card payments switched on. With them off,
  // the webhook stays, so a payment that was already under way still lands.
  const takesPayPalCards = cardProviders.includes("paypal");
  // The same split for Tilopay: starting a payment needs cards on; confirming
  // one already made, and Tilopay's webhook, only need the client on Tilopay.
  const usesTilopay = providers.includes("tilopay");
  const takesTilopayCards = cardProviders.includes("tilopay");

  router.get("/api/health", healthHandler);

  router.post(
    "/api/search",
    async (request) => {
      const searchRequest = validateSearchRequest(request.body);
      return handleAvailabilitySearch(
        searchRequest,
        config,
        request.responseHeaders,
        request.observability,
        conversionContextFromRequest(request, config.allowedOrigins)
      );
    },
    { requireJsonBody: true, abuseProtection: "availabilitySearch" }
  );

  // Display-only USD → CRC rate for the Spanish booking flow. No parameters:
  // one currency pair, one cached answer for every caller.
  router.get("/api/exchange-rate", async (request) => {
    return handleExchangeRateRequest(config, request.responseHeaders, request.observability);
  }, { abuseProtection: "publicRead" });

  // The client's homes and whether each can be booked right now, for its website.
  router.get("/api/properties", async (request) => {
    return handlePropertyListRequest(config, request.responseHeaders, request.observability);
  }, { abuseProtection: "publicRead" });

  // How guests can pay right now, so the site hides a payment option that is off.
  router.get("/api/payment-methods", async (request) => {
    return handlePaymentMethodsRequest(config, request.responseHeaders);
  }, { abuseProtection: "publicRead" });

  router.get("/api/calendar/:apartmentSlug", async (request) => {
    const calendarRequest = validateCalendarRequest(request.pathParams, request.query, clientFor(config).id);
    return handleCalendarRequest(calendarRequest, config, request.responseHeaders, request.observability);
  }, { abuseProtection: "publicRead" });

  // Anonymous, consent-exempt pageview beacon — see siteMetrics.ts for why
  // this never checks CookieConsentService state on the frontend.
  router.post(
    "/api/metrics/pageview",
    async (request) => {
      const body = validateMetricsPageviewRequest(request.body);
      return handleRecordPageview(body, request, config);
    },
    { requireJsonBody: true, abuseProtection: "metricsIngest" }
  );

  // The card-payment hold, one route for every card provider the client takes
  // now. The body's paymentMethod picks the provider.
  if (cardProviders.length > 0) {
    router.post(
      "/api/holds",
      async (request) => {
        const holdRequest = validateHoldRequest(request.body, cardProviders);
        return holdRequest.paymentMethod === "tilopay"
          ? handleCreateTilopayHold(holdRequest, request, config)
          : handleCreatePayPalHold(holdRequest, request, config);
      },
      { requireJsonBody: true, requireIdempotencyKey: true, abuseProtection: "holdCreate" }
    );
  }

  if (takesTilopayCards) {
    router.post(
      "/api/tilopay/order",
      async (request) => {
        const body = validateTilopayOrderRequest(request.body);
        return handleCreateTilopayOrder(body, request, config);
      },
      { requireJsonBody: true, requireIdempotencyKey: true, abuseProtection: "paymentCreate" }
    );
  }

  if (usesTilopay) {
    router.post(
      "/api/tilopay/confirm",
      async (request) => {
        const body = validateTilopayConfirmRequest(request.body);
        return handleConfirmTilopayPayment(body, request, config);
      },
      { requireJsonBody: true, requireIdempotencyKey: true, abuseProtection: "paymentCapture" }
    );

    // No signature header exists; the handler only ever looks the order up
    // with Tilopay (tilopayPayments.ts).
    router.post(
      "/api/webhooks/tilopay",
      async (request) => {
        assertJsonObject(request.body);
        return handleTilopayWebhook(request, config);
      },
      { requireJsonBody: true, preserveRawBody: true, abuseProtection: "webhook" }
    );
  }

  // Resumes an in-progress hold from a payment-pending/deposit-instructions
  // email link — see holdResume.ts for the auth model per payment method.
  router.get("/api/holds/:bookingSessionId", async (request) => {
    const { bookingSessionId } = validateBookingSessionPathParams(request.pathParams);
    return handleGetHoldState(bookingSessionId, request, config);
  }, { abuseProtection: "portalRead" });

  // The guest letting go of their own unpaid hold, to switch payment method.
  router.post(
    "/api/holds/:bookingSessionId/release",
    async (request) => {
      const { bookingSessionId } = validateBookingSessionPathParams(request.pathParams);
      return handleReleaseHold(bookingSessionId, request, config);
    },
    { requireIdempotencyKey: true, abuseProtection: "holdCreate" }
  );

  // PayPal orders, for clients that take cards through PayPal with cards on.
  if (takesPayPalCards) {
    router.post(
      "/api/paypal/order",
      async (request) => {
        const body = validateBookingSessionRequest(request.body);
        return handleCreatePayPalOrder(body, request, config);
      },
      { requireJsonBody: true, requireIdempotencyKey: true, abuseProtection: "paymentCreate" }
    );

    router.post(
      "/api/bookings/:bookingSessionId/paypal/create-order",
      async (request) => {
        const body = validateBookingSessionPathParams(request.pathParams);
        return handleCreatePayPalOrder(body, request, config);
      },
      { requireIdempotencyKey: true, abuseProtection: "paymentCreate" }
    );
  }

  // Capturing an order a guest has already approved stays open whenever the
  // client is on PayPal, so switching cards off never strands a payment.
  if (usesPayPal) {
    router.post(
      "/api/paypal/capture",
      async (request) => {
        const body = validatePayPalCaptureRequest(request.body);
        return handleCapturePayPalOrder(body, request, config);
      },
      { requireJsonBody: true, requireIdempotencyKey: true, abuseProtection: "paymentCapture" }
    );

    router.post(
      "/api/bookings/:bookingSessionId/paypal/capture",
      async (request) => {
        const body = validatePayPalCapturePathRequest(request.pathParams, request.body);
        return handleCapturePayPalOrder(body, request, config);
      },
      { requireJsonBody: true, requireIdempotencyKey: true, abuseProtection: "paymentCapture" }
    );
  }

  router.post(
    "/api/deposit-holds",
    async (request) => {
      const holdRequest = validateDepositHoldRequest(request.body);
      return handleCreateDepositHold(holdRequest, request, config);
    },
    { requireJsonBody: true, requireIdempotencyKey: true, abuseProtection: "holdCreate" }
  );

  // Staff deposit review. GET renders a one-screen summary with a single button;
  // the POST performs the action. Splitting them keeps email scanners and
  // link-preview bots from confirming bookings by merely fetching the URL.
  router.get("/api/staff/deposit-review/:token", async (request) => {
    const token = validateStaffReviewToken(request.pathParams);
    return handleStaffDepositReviewPage(token, request, config);
  }, { abuseProtection: "portalRead" });

  router.post(
    "/api/staff/deposit-review",
    async (request) => {
      const token = validateStaffReviewSubmit(request.rawBody, request.body);
      return handleStaffDepositReviewSubmit(token, request, config);
    },
    { allowFormEncodedBody: true, preserveRawBody: true, abuseProtection: "portalWrite" }
  );

  router.get("/api/deposit-handoff", async (request) => {
    const query = validateDepositHandoffQuery(request.query);
    return handleManualDepositHandoff(query, config, request.responseHeaders, request.observability);
  }, { abuseProtection: "publicRead" });

  router.post(
    "/api/deposit-handoff/events",
    async (request) => {
      const event = validateDepositHandoffEvent(request.body);
      return handleManualDepositHandoffEvent(event, config, request.responseHeaders, request.observability);
    },
    { requireJsonBody: true, requireIdempotencyKey: true, abuseProtection: "depositEvent" }
  );

  router.post(
    "/api/deposit-receipt/upload-url",
    async (request) => {
      const body = validateDepositReceiptUploadUrlRequest(request.body);
      return handleDepositReceiptUploadUrl(
        body,
        config,
        request.responseHeaders,
        request.observability,
        getHeader(request.headers, "authorization")
      );
    },
    { requireJsonBody: true, abuseProtection: "depositEvent" }
  );

  router.post(
    "/api/deposit-receipt/confirm",
    async (request) => {
      const body = validateDepositReceiptConfirmRequest(request.body);
      return handleDepositReceiptConfirm(
        body,
        config,
        request.responseHeaders,
        request.observability,
        getHeader(request.headers, "authorization")
      );
    },
    { requireJsonBody: true, requireIdempotencyKey: true, abuseProtection: "depositEvent" }
  );

  // PayPal's webhook, for clients that take cards through PayPal.
  if (usesPayPal) {
    router.post(
      "/api/webhooks/paypal",
      async (request) => {
        assertJsonObject(request.body);
        assertPayPalWebhookHeaders(request);
        return handlePayPalWebhook(request, config);
      },
      { requireJsonBody: true, preserveRawBody: true, abuseProtection: "webhook" }
    );
  }

  router.post(
    "/api/webhooks/smoobu",
    async (request) => {
      const body = assertJsonObject(request.body);
      return handleSmoobuWebhook(request, config, body);
    },
    { requireJsonBody: true, preserveRawBody: true, rejectQuerySecrets: true, abuseProtection: "webhook" }
  );

  router.post(
    "/api/portal/login",
    async (request) => {
      const body = validatePortalLogin(request.body);
      return handlePortalLogin(body, request, config);
    },
    { requireJsonBody: true, abuseProtection: "portalLogin" }
  );

  router.get("/api/portal/reservation/:reservationPublicId", async (request) => {
    const reservationPublicId = validateReservationPublicId(request.pathParams);
    return handlePortalReservation(reservationPublicId, request, config);
  }, { abuseProtection: "portalRead" });

  router.post(
    "/api/portal/reservation/:reservationPublicId/help-request",
    async (request) => {
      const reservationPublicId = validateReservationPublicId(request.pathParams);
      const body = validatePortalMessage(request.body);
      return handlePortalHelpRequest(reservationPublicId, body, request, config);
    },
    { requireJsonBody: true, requireIdempotencyKey: true, abuseProtection: "portalWrite" }
  );

  router.post(
    "/api/portal/reservation/:reservationPublicId/cancellation-request",
    async (request) => {
      const reservationPublicId = validateReservationPublicId(request.pathParams);
      const body = validateCancellationRequest(request.body);
      return handlePortalCancellationRequest(reservationPublicId, body, request, config);
    },
    { requireJsonBody: true, requireIdempotencyKey: true, abuseProtection: "portalWrite" }
  );

  router.post(
    "/api/portal/reservation/:reservationPublicId/cancel",
    async (request) => {
      const reservationPublicId = validateReservationPublicId(request.pathParams);
      const body = validateCancellationRequest(request.body);
      return handlePortalCancelBooking(reservationPublicId, body, request, config);
    },
    { requireJsonBody: true, requireIdempotencyKey: true, abuseProtection: "portalWrite" }
  );

  router.put(
    "/api/portal/reservation/:reservationPublicId/guests",
    async (request) => {
      const reservationPublicId = validateReservationPublicId(request.pathParams);
      const body = validateGuestUpdateRequest(request.body);
      return handlePortalGuestUpdate(reservationPublicId, body, request, config);
    },
    { requireJsonBody: true, abuseProtection: "portalWrite" }
  );

  return router;
}

function healthHandler(request: RouteRequest) {
  return jsonResponse(
    200,
    {
      status: "ok",
      service: "booking-api",
      correlationId: request.correlationId,
    },
    request.responseHeaders
  );
}

function assertPayPalWebhookHeaders(request: RouteRequest): void {
  const certUrl = getHeader(request.headers, "paypal-cert-url");
  const requiredHeaders = [
    "paypal-auth-algo",
    "paypal-cert-url",
    "paypal-transmission-id",
    "paypal-transmission-sig",
    "paypal-transmission-time",
  ];

  const missing = requiredHeaders.filter((header) => !getHeader(request.headers, header));
  if (missing.length > 0) {
    throw new ApiError(400, "invalid_webhook_headers", "PayPal webhook verification headers are required.", {
      fieldErrors: {
        headers: missing.map((header) => `${header}_required`),
      },
    });
  }

  if (!certUrl) {
    return;
  }

  let parsed: URL;
  try {
    parsed = new URL(certUrl);
  } catch {
    throw new ApiError(400, "invalid_webhook_headers", "PayPal cert URL is invalid.");
  }

  const hostname = parsed.hostname.toLowerCase();
  if (parsed.protocol !== "https:" || (hostname !== "paypal.com" && !hostname.endsWith(".paypal.com"))) {
    throw new ApiError(400, "invalid_webhook_headers", "PayPal cert URL host is not allowed.");
  }
}

