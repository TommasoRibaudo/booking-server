/**
 * Client registry. Each business served by this API has one entry.
 *
 * Kalawala is the default client: every route, webhook and scheduled job that
 * existed before multi-client support means Kalawala, and code that is handed
 * a config without a client falls back to it (see clientFor).
 */

import type { BookingApiConfig } from "../types";
import { jacoClient } from "./jaco";
import { kalawalaClient } from "./kalawala";
import type { ClientConfig, PaymentProvider } from "./types";

export type { ClientConfig, PaymentProvider } from "./types";

export const DEFAULT_CLIENT_ID = "kalawala";

// Registered isn't enabled: a client other than Kalawala serves nothing until
// BOOKING_API_ENABLED_CLIENTS names it (clientConfig.ts, enabledClients).
const CLIENTS: ReadonlyMap<string, ClientConfig> = new Map([
  [kalawalaClient.id, kalawalaClient],
  [jacoClient.id, jacoClient],
]);

export function getClient(id: string): ClientConfig | undefined {
  return CLIENTS.get(id);
}

/** Every client in the registry, the default one first. */
export function registeredClients(): readonly ClientConfig[] {
  return [...CLIENTS.values()];
}

export const defaultClient: ClientConfig = kalawalaClient;

/**
 * Prefix for new reservation ids. A client id that exists only in the database
 * (the isolation tests' second client) gets the first three letters of its id,
 * so it never mints an id that looks like another client's.
 */
export function reservationPrefixFor(clientId: string): string {
  return getClient(clientId)?.reservationPrefix ?? clientId.slice(0, 3).toUpperCase();
}

/**
 * The client a request or job is running for. Configs built before clients
 * existed (Kalawala's Lambda config, older tests) carry none, which means
 * Kalawala.
 */
export function clientFor(config: Pick<BookingApiConfig, "client">): ClientConfig {
  return config.client ?? defaultClient;
}

/** The provider that takes a client's card payments; PayPal unless the client says otherwise. */
export function paymentProviderFor(client: Pick<ClientConfig, "payments">): PaymentProvider {
  return client.payments?.provider ?? "paypal";
}

/**
 * Card providers this server has a payment flow for. Tilopay joins when its
 * routes exist; until then a Tilopay client books by bank deposit only.
 */
const IMPLEMENTED_CARD_PROVIDERS: ReadonlySet<PaymentProvider> = new Set(["paypal"]);

/**
 * The provider a guest of this client can pay by card with right now, or null
 * when card payments are off for it (bank deposit only).
 */
export function cardPaymentProviderFor(client: Pick<ClientConfig, "payments">): PaymentProvider | null {
  if (client.payments?.cardEnabled === false) {
    return null;
  }
  const provider = paymentProviderFor(client);
  return IMPLEMENTED_CARD_PROVIDERS.has(provider) ? provider : null;
}
