/**
 * GET /api/payment-methods (and /api/c/:client/payment-methods): how a guest
 * of this client can pay right now, so its website shows only those options.
 *
 *   { "paymentMethods": { "card": { "enabled": true, "provider": "paypal",
 *                                   "providers": ["paypal", "tilopay"],
 *                                   "installments": { "enabled": false } },
 *                         "bankDeposit": { "enabled": true } } }
 *
 * `providers` is every card provider the guest can pick now, main one first;
 * `provider` is the first of them, as before a client could have several.
 * `installments` says whether the site offers paying in instalments (BAC
 * Minicuotas, taken through Tilopay; see tilopayInstallmentsFor).
 * Card payments are off (`enabled: false`, `provider: null`, `providers: []`)
 * when the client has switched them all off or none has a payment flow on this
 * server yet. Bank deposit is open to every client.
 *
 * It changes only with a deploy, so browsers and CDNs may cache it briefly.
 */

import { cardPaymentProvidersFor, clientFor, tilopayInstallmentsFor, type PaymentProvider } from "./clients";
import { jsonResponse } from "./http/response";
import type { ApiResponse, BookingApiConfig, HeadersMap } from "./types";

export const PAYMENT_METHODS_MAX_AGE_SECONDS = 300;

export interface PaymentMethodsResponse {
  paymentMethods: {
    card: {
      enabled: boolean;
      provider: PaymentProvider | null;
      providers: PaymentProvider[];
      installments: { enabled: boolean };
    };
    bankDeposit: { enabled: boolean };
  };
}

export function paymentMethodsFor(config: Pick<BookingApiConfig, "client">): PaymentMethodsResponse {
  const client = clientFor(config);
  const providers = [...cardPaymentProvidersFor(client)];
  const provider = providers[0] ?? null;
  return {
    paymentMethods: {
      card: { enabled: provider !== null, provider, providers, installments: { enabled: tilopayInstallmentsFor(client) } },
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
