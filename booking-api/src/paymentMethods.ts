/**
 * GET /api/payment-methods (and /api/c/:client/payment-methods): how a guest
 * of this client can pay right now, so its website shows only those options.
 *
 *   { "paymentMethods": { "card": { "enabled": true, "provider": "paypal" },
 *                         "bankDeposit": { "enabled": true } } }
 *
 * Card payments are off (`enabled: false`, `provider: null`) when the client
 * has switched them off (payments.cardEnabled) or its provider has no payment
 * flow on this server yet. Bank deposit is open to every client.
 *
 * It changes only with a deploy, so browsers and CDNs may cache it briefly.
 */

import { cardPaymentProviderFor, clientFor, type PaymentProvider } from "./clients";
import { jsonResponse } from "./http/response";
import type { ApiResponse, BookingApiConfig, HeadersMap } from "./types";

export const PAYMENT_METHODS_MAX_AGE_SECONDS = 300;

export interface PaymentMethodsResponse {
  paymentMethods: {
    card: { enabled: boolean; provider: PaymentProvider | null };
    bankDeposit: { enabled: boolean };
  };
}

export function paymentMethodsFor(config: Pick<BookingApiConfig, "client">): PaymentMethodsResponse {
  const provider = cardPaymentProviderFor(clientFor(config));
  return {
    paymentMethods: {
      card: { enabled: provider !== null, provider },
      bankDeposit: { enabled: true },
    },
  };
}

export function handlePaymentMethodsRequest(config: BookingApiConfig, responseHeaders: HeadersMap): ApiResponse {
  return jsonResponse(200, paymentMethodsFor(config), {
    ...responseHeaders,
    "Cache-Control": `public, max-age=${PAYMENT_METHODS_MAX_AGE_SECONDS}`,
  });
}
