/**
 * Builds the BookingApiConfig a request or job uses for one client.
 *
 * The Lambda loads one config from its environment. Those values are
 * Kalawala's: its secrets, Smoobu account, SES sender, origins and tracking IDs.
 *
 * - For Kalawala, configForClient returns that config itself (the same object),
 *   so Kalawala's path cannot change.
 * - For any other client, it returns a copy where every business-specific value
 *   comes from the client's own settings and Secrets Manager entry. Values the
 *   client doesn't set are left empty, never inherited from Kalawala:
 *   - no staff address means staff emails are skipped;
 *   - server-side conversion tracking (GA4, Meta, PostHog) is off;
 *   - repositories are dropped so they are rebuilt for this client.
 *
 * Server-wide values are shared: the database, HTTP limits, observability, S3
 * bucket, exchange rates and the API's own base URL. Hold lifetimes and the
 * CAPTCHA provider are the server's unless the client sets its own.
 */

import { DEFAULT_CLIENT_ID, paymentProvidersFor, registeredClients } from "./clients";
import type { ClientConfig } from "./clients/types";
import {
  AwsSdkClientSecretEntry,
  ClientSecretEntry,
  ClientSecretProvider,
  MissingClientSecretEntry,
} from "./clientSecrets";
import type { BookingApiConfig, CaptchaProvider } from "./types";

/**
 * The clients besides the default one that `base` should serve: the ids in
 * BOOKING_API_ENABLED_CLIENTS that exist in the registry. An unknown id is
 * ignored rather than fatal, so a typo in the environment can't take Kalawala
 * down. `registry` is a test seam.
 */
export function enabledClients(
  base: Pick<BookingApiConfig, "enabledClientIds">,
  registry: readonly ClientConfig[] = registeredClients()
): ClientConfig[] {
  const wanted = new Set(base.enabledClientIds ?? []);
  return registry.filter((client) => client.id !== DEFAULT_CLIENT_ID && wanted.has(client.id));
}

/** Path prefix of a client's routes: "/api" for the default client, "/api/c/<id>" for the others. */
export function apiBasePath(client: Pick<ClientConfig, "id">): string {
  return client.id === DEFAULT_CLIENT_ID ? "/api" : `/api/c/${client.id}`;
}

export interface ConfigForClientOptions {
  /** Tests only: replaces the Secrets Manager lookup for the client's entry. */
  secretEntry?: ClientSecretEntry;
}

// One derived config per (base config, client), so per-config caches such as
// the PayPal OAuth client and the repository initialisation are reused.
const derived = new WeakMap<BookingApiConfig, Map<string, BookingApiConfig>>();

export function configForClient(
  base: BookingApiConfig,
  client: ClientConfig,
  options: ConfigForClientOptions = {}
): BookingApiConfig {
  if (base.client && base.client.id !== DEFAULT_CLIENT_ID) {
    throw new Error("configForClient needs the server config, not another client's config.");
  }
  if (client.id === DEFAULT_CLIENT_ID) {
    return base;
  }

  const cacheable = options.secretEntry === undefined;
  if (cacheable) {
    const hit = derived.get(base)?.get(client.id);
    if (hit) return hit;
  }

  const settings = client.settings;
  if (!settings) {
    throw new Error(`Client '${client.id}' has no settings; only the default client may omit them.`);
  }

  const secretEntry =
    options.secretEntry ??
    (base.clientSecretsIdPrefix
      ? new AwsSdkClientSecretEntry(`${base.clientSecretsIdPrefix}${client.id}`, undefined, undefined, {
          paypal: paymentProvidersFor(client).includes("paypal"),
        })
      : new MissingClientSecretEntry(client.id));

  const cardHoldTtlMinutes = positiveIntegerSetting(client, "holds.cardHoldTtlMinutes", settings.holds?.cardHoldTtlMinutes);
  const depositHoldTtlHours = positiveIntegerSetting(client, "holds.depositHoldTtlHours", settings.holds?.depositHoldTtlHours);

  const config: BookingApiConfig = {
    ...base,
    client,
    secrets: new ClientSecretProvider(base.secrets, secretEntry),
    allowedOrigins: [...settings.allowedOrigins],
    bookingPageBaseUrl: settings.bookingPageBaseUrl ?? "",
    smoobu: {
      ...base.smoobu,
      customerId: settings.smoobu.customerId,
      holdChannelId: settings.smoobu.holdChannelId,
    },
    paypal: {
      ...base.paypal,
      ...(settings.paypalBaseUrl ? { baseUrl: settings.paypalBaseUrl } : {}),
      // Used only when an order request has no Origin header. The base config's
      // URLs point at Kalawala's site, so they are never inherited.
      ...fallbackReturnUrls(client, settings.bookingPageBaseUrl),
    },
    email: {
      region: base.email.region,
      disabled: base.email.disabled,
      configurationSetName: base.email.configurationSetName,
      fromAddress: settings.email.fromAddress,
      staffNotificationEmail: settings.email.staffNotificationEmail,
      contactEmail: settings.email.contactEmail,
      contactWhatsAppUrl: settings.email.contactWhatsAppUrl,
    },
    hold: {
      ...base.hold,
      ...(cardHoldTtlMinutes !== undefined ? { defaultTtlMinutes: cardHoldTtlMinutes } : {}),
    },
    // A server without deposit settings has no deposit flow to adjust.
    deposit:
      base.deposit && depositHoldTtlHours !== undefined
        ? { ...base.deposit, holdTtlHours: depositHoldTtlHours }
        : base.deposit,
    abuseProtection: clientAbuseProtection(base.abuseProtection, settings.captchaProvider),
    // Kalawala's GA4, Meta and PostHog IDs. Per-client tracking is not supported yet.
    serverConversions: undefined,
    // Repositories in the base config are scoped to Kalawala.
    bookingSessions: undefined,
    holds: undefined,
    payments: undefined,
    webhookEvents: undefined,
    portalSessions: undefined,
    propertyCatalog: undefined,
  };

  if (cacheable) {
    let byClient = derived.get(base);
    if (!byClient) {
      byClient = new Map();
      derived.set(base, byClient);
    }
    byClient.set(client.id, config);
  }
  return config;
}

/**
 * The server's abuse protection with this client's CAPTCHA verifier.
 *
 * An env-supplied CAPTCHA key is Kalawala's, so it is dropped: the verifier
 * reads the key from this client's own secrets. A client may name its own
 * provider; a verify URL set for another provider is then dropped too, so the
 * provider's own endpoint is used. A server with no verifier gets none.
 */
function clientAbuseProtection(
  base: BookingApiConfig["abuseProtection"],
  captchaProvider: CaptchaProvider | undefined
): BookingApiConfig["abuseProtection"] {
  const { captchaVerifier, ...rest } = base;
  if (!captchaVerifier) {
    return rest;
  }
  const { secretKey: _kalawalaKey, verifyUrl, ...verifier } = captchaVerifier;
  const provider = captchaProvider ?? verifier.provider;
  return {
    ...rest,
    captchaVerifier: {
      ...verifier,
      provider,
      ...(verifyUrl && provider === verifier.provider ? { verifyUrl } : {}),
    },
  };
}

/** A setting that must be a whole number above zero when it is set at all. */
function positiveIntegerSetting(client: ClientConfig, name: string, value: number | undefined): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`Client '${client.id}' setting ${name} must be a whole number above zero, got ${value}.`);
  }
  return value;
}

/** The client's own booking page, in English, for a payment request that arrives without an Origin. */
function fallbackReturnUrls(
  client: ClientConfig,
  bookingPageBaseUrl: string | undefined
): { orderReturnUrl: string; orderCancelUrl: string } {
  const origin = bookingPageBaseUrl?.trim().replace(/\/+$/, "");
  if (!origin) {
    return { orderReturnUrl: "", orderCancelUrl: "" };
  }
  const bookPage = `${origin}${client.links.bookPath("en")}`;
  return { orderReturnUrl: `${bookPage}/return`, orderCancelUrl: bookPage };
}
