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
import type { ClientConfig, PaymentProvider, TilopayEnvironment } from "./types";

export type { ClientConfig, PaymentProvider, TilopayEnvironment } from "./types";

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

/** The client's main card provider; PayPal unless the client says otherwise. */
export function paymentProviderFor(client: Pick<ClientConfig, "payments">): PaymentProvider {
  return client.payments?.provider ?? "paypal";
}

/**
 * Every card provider the client is set up with, main one first, whether or
 * not it takes new payments now. A provider in this list keeps its confirm
 * route, webhook and reconciliation, so a payment already under way finishes.
 */
export function paymentProvidersFor(client: Pick<ClientConfig, "payments">): readonly PaymentProvider[] {
  const providers: PaymentProvider[] = [paymentProviderFor(client)];
  for (const extra of client.payments?.alsoAccept ?? []) {
    if (!providers.includes(extra.provider)) providers.push(extra.provider);
  }
  return providers;
}

/** Card providers this server has a payment flow for. */
const IMPLEMENTED_CARD_PROVIDERS: ReadonlySet<PaymentProvider> = new Set(["paypal", "tilopay"]);

/**
 * The providers a guest of this client can start a card payment with right
 * now, main one first. Empty when card payments are off (bank deposit only).
 */
export function cardPaymentProvidersFor(client: Pick<ClientConfig, "payments">): readonly PaymentProvider[] {
  const switches = [
    { provider: paymentProviderFor(client), cardEnabled: client.payments?.cardEnabled },
    ...(client.payments?.alsoAccept ?? []),
  ];
  const providers: PaymentProvider[] = [];
  for (const entry of switches) {
    if (entry.cardEnabled === false) continue;
    if (!IMPLEMENTED_CARD_PROVIDERS.has(entry.provider)) continue;
    if (!providers.includes(entry.provider)) providers.push(entry.provider);
  }
  return providers;
}

/**
 * The provider a guest of this client is offered first for a card payment,
 * or null when card payments are off (bank deposit only).
 */
export function cardPaymentProviderFor(client: Pick<ClientConfig, "payments">): PaymentProvider | null {
  return cardPaymentProvidersFor(client)[0] ?? null;
}

/**
 * Whether guests can pick paying in instalments (BAC Minicuotas through
 * Tilopay): switched on, and Tilopay is taking this client's cards now.
 */
export function tilopayInstallmentsFor(client: Pick<ClientConfig, "payments">): boolean {
  return client.payments?.tilopayInstallments?.enabled === true && cardPaymentProvidersFor(client).includes("tilopay");
}

/** The Tilopay mode this client's payments must be made in to confirm a booking. */
export function tilopayEnvironmentFor(client: Pick<ClientConfig, "payments" | "settings">): TilopayEnvironment {
  return client.settings?.tilopay?.environment ?? client.payments?.tilopayEnvironment ?? "production";
}
