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
 * Server-wide values are shared: the database, HTTP limits, hold timings,
 * observability, S3 bucket, exchange rates and the API's own base URL.
 */

import { DEFAULT_CLIENT_ID, registeredClients } from "./clients";
import type { ClientConfig } from "./clients/types";
import {
  AwsSdkClientSecretEntry,
  ClientSecretEntry,
  ClientSecretProvider,
  MissingClientSecretEntry,
} from "./clientSecrets";
import type { BookingApiConfig } from "./types";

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
      ? new AwsSdkClientSecretEntry(`${base.clientSecretsIdPrefix}${client.id}`)
      : new MissingClientSecretEntry(client.id));

  const { captchaVerifier, ...abuseProtection } = base.abuseProtection;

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
    abuseProtection: {
      ...abuseProtection,
      // An env-supplied CAPTCHA key is Kalawala's. Without one the verifier
      // reads the key from this client's own secrets.
      ...(captchaVerifier ? { captchaVerifier: { ...captchaVerifier, secretKey: undefined } } : {}),
    },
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
