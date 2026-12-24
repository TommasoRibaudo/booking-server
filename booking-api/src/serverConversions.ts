/**
 * Server-side conversion reporting to GA4 and Meta.
 *
 * The browser is not a reliable place to report a sale:
 *
 *   * A manual-deposit booking is confirmed by staff hours later via the signed
 *     link in depositConfirm.ts. The guest's browser is long gone, so no
 *     client-side event can ever fire for that entire revenue channel.
 *   * Ad blockers and ITP drop a large share of browser Purchase beacons.
 *
 * So the API is the authoritative source for funnel events. GA4 receives them
 * *only* from here — the Measurement Protocol has no deduplication mechanism
 * beyond `transaction_id` on purchase, so mirroring browser events would double
 * count every one. Meta does dedupe on `event_id`, so the pixel keeps firing and
 * the two collapse; this module must therefore reproduce the browser's event IDs
 * exactly (see BookingAnalytics.service.ts on the frontend).
 *
 * PostHog (product analytics, see docs/own_booking_engine/funnel.md) gets one
 * event from here: `booking_confirmed_server`, sent alongside every `purchase`.
 * It is deliberately *not* named `booking_confirmed`, so it never double counts
 * the browser event; it exists because the browser one misses every deposit
 * booking and every guest who declined analytics cookies. It carries no guest
 * PII and creates no person profile, so unlike GA4/Meta it is not gated on
 * marketing consent. Purchase is reported from up to three places for one
 * PayPal booking (capture, webhook, reconciliation sweep); a deterministic
 * `uuid` / `$insert_id` per reservation lets PostHog collapse any repeats.
 *
 * Everything here is best-effort. A reporting failure must never break a booking,
 * so every entry point swallows its errors and logs instead.
 */

import { createHash } from "crypto";
import { BookingSessionRecord, BookingTrackingIdentifiers, ConversionRequestContext } from "./bookingSessions";
import { getHeader } from "./http/request";
import { ObservabilityLogger, RouteRequest } from "./types";

const GA4_ENDPOINT = "https://www.google-analytics.com/mp/collect";
const GA4_DEBUG_ENDPOINT = "https://www.google-analytics.com/debug/mp/collect";
const META_API_VERSION = "v21.0";
const DEFAULT_TIMEOUT_MS = 3_000;
export const DEFAULT_POSTHOG_HOST = "https://us.i.posthog.com";
// Shorter than the GA4/Meta budget: this runs on the staff confirm and PayPal
// capture requests and must never noticeably hold them up.
const DEFAULT_POSTHOG_TIMEOUT_MS = 2_000;
export const POSTHOG_BOOKING_CONFIRMED_EVENT = "booking_confirmed_server";

export interface ServerConversionConfig {
  /** GA4 measurement ID, e.g. G-XXXXXXXXXX. Absent disables GA4 reporting. */
  ga4MeasurementId?: string;
  /** Created under the GA4 data stream. Absent disables GA4 reporting. */
  ga4ApiSecret?: string;
  /** Meta dataset / pixel ID. Absent disables Meta reporting. */
  metaPixelId?: string;
  /** Meta Conversions API access token. Absent disables Meta reporting. */
  metaCapiAccessToken?: string;
  /** Routes GA4 to the validation endpoint, which returns explicit errors. */
  debug?: boolean;
  /** Echoed to Meta so events land in the Test Events tab instead of live data. */
  metaTestEventCode?: string;
  /**
   * PostHog project API key (the public `phc_` key the browser also ships).
   * Absent disables the server-side `booking_confirmed_server` event.
   */
  posthogProjectApiKey?: string;
  /** PostHog ingestion host. Defaults to DEFAULT_POSTHOG_HOST (US cloud). */
  posthogHost?: string;
  /** Overrides DEFAULT_POSTHOG_TIMEOUT_MS. */
  posthogTimeoutMs?: number;
  /** Which tenant these events belong to ("kalawala"); sent as `client_id`. */
  clientId?: string;
  timeoutMs?: number;
  /**
   * Supplies `ga4ApiSecret` and `metaCapiAccessToken` from Secrets Manager at
   * call time. loadConfig sets it; without it those two values are never
   * filled in from the secret, so GA4 and Meta stay off.
   */
  resolveSecrets?: () => Promise<Pick<ServerConversionConfig, "ga4ApiSecret" | "metaCapiAccessToken">>;
}

/**
 * Fills the GA4 API secret and Meta CAPI token from `resolveSecrets` when the
 * config does not carry them. Values set directly on the config win. A failed
 * lookup leaves GA4/Meta off for this event; PostHog needs no secret.
 */
async function withResolvedSecrets(
  config: ServerConversionConfig,
  logger: ObservabilityLogger
): Promise<ServerConversionConfig> {
  if (!config.resolveSecrets || (config.ga4ApiSecret && config.metaCapiAccessToken)) {
    return config;
  }

  try {
    const resolved = await config.resolveSecrets();
    return {
      ...config,
      ...(!config.ga4ApiSecret && resolved.ga4ApiSecret ? { ga4ApiSecret: resolved.ga4ApiSecret } : {}),
      ...(!config.metaCapiAccessToken && resolved.metaCapiAccessToken
        ? { metaCapiAccessToken: resolved.metaCapiAccessToken }
        : {}),
    };
  } catch (error) {
    logger.warn("server_conversion_secrets_unavailable", {
      error: error instanceof Error ? error.message : String(error),
    });
    return config;
  }
}

const MAX_CONTEXT_VALUE_LENGTH = 1_024;

/**
 * The guest's own request, described for Meta. Call it only on requests made by
 * the guest's browser, never on webhooks or staff pages.
 *
 * The page comes from Referer, falling back to Origin, and only counts when it
 * is one of the client's own sites. Browsers send just the origin cross-site by
 * default, which is enough for Meta. The query string is always dropped: it can
 * carry reservation codes or personal details.
 */
export function conversionContextFromRequest(
  request: Pick<RouteRequest, "headers" | "clientIp" | "userAgent">,
  allowedOrigins: readonly string[]
): ConversionRequestContext {
  const eventSourceUrl =
    ownPageUrl(getHeader(request.headers, "referer"), allowedOrigins) ??
    ownPageUrl(getHeader(request.headers, "origin"), allowedOrigins);
  const userAgent = request.userAgent?.trim().slice(0, MAX_CONTEXT_VALUE_LENGTH);

  return {
    ...(eventSourceUrl ? { eventSourceUrl } : {}),
    ...(request.clientIp ? { clientIpAddress: request.clientIp } : {}),
    ...(userAgent ? { userAgent } : {}),
  };
}

function ownPageUrl(value: string | undefined, allowedOrigins: readonly string[]): string | undefined {
  if (!value) {
    return undefined;
  }
  try {
    const url = new URL(value);
    const page = `${url.origin}${url.pathname}`;
    return allowedOrigins.includes(url.origin) && page.length <= MAX_CONTEXT_VALUE_LENGTH ? page : undefined;
  } catch {
    return undefined;
  }
}

export interface ServerConversionReporter {
  reportSearch(session: BookingSessionRecord, context?: ConversionRequestContext): Promise<void>;
  reportBeginCheckout(session: BookingSessionRecord, context?: ConversionRequestContext): Promise<void>;
  reportAddPaymentInfo(session: BookingSessionRecord, context?: ConversionRequestContext): Promise<void>;
  reportPurchase(session: BookingSessionRecord, context?: ConversionRequestContext): Promise<void>;
  /** PostHog `booking_confirmed_server`. Not consent-gated: it carries no PII. */
  reportBookingConfirmed(session: BookingSessionRecord): Promise<void>;
}

type FetchFn = (input: string, init: RequestInit) => Promise<Response>;

interface EventSpec {
  ga4Name: string;
  metaName: string;
  /** Must match the eventID the browser sends, or Meta counts the event twice. */
  eventId: (session: BookingSessionRecord) => string;
  /** Purchase carries revenue; upper-funnel events do not always. */
  includeValue: boolean;
}

const SEARCH: EventSpec = {
  ga4Name: "search",
  metaName: "Search",
  eventId: (session) => session.id,
  includeValue: false,
};

const BEGIN_CHECKOUT: EventSpec = {
  ga4Name: "begin_checkout",
  metaName: "InitiateCheckout",
  eventId: (session) => session.quoteId,
  includeValue: true,
};

const ADD_PAYMENT_INFO: EventSpec = {
  ga4Name: "add_payment_info",
  metaName: "AddPaymentInfo",
  // Mirrors `${quote_id}-${payment_type}` from BookingAnalytics.service.ts.
  eventId: (session) => `${session.quoteId}-${session.paymentMethod ?? "unknown"}`,
  includeValue: true,
};

const PURCHASE: EventSpec = {
  ga4Name: "purchase",
  metaName: "Purchase",
  eventId: (session) => session.reservationPublicId,
  includeValue: true,
};

/** SHA-256 hex of a normalised value, as Meta requires for user identifiers. */
function hashUserData(value: string): string {
  return createHash("sha256").update(value.trim().toLowerCase(), "utf8").digest("hex");
}

/**
 * Phone numbers must be hashed in E.164-ish form: digits only, no punctuation,
 * or the hash will not match Meta's index and the signal is wasted.
 */
function hashPhone(value: string): string {
  const digits = value.replace(/[^\d]/g, "");
  return digits ? createHash("sha256").update(digits, "utf8").digest("hex") : "";
}

function centsToDecimal(cents: number): number {
  return cents / 100;
}

/**
 * A UUID derived from `seed`, so every path that reports the same booking sends
 * the same event uuid and PostHog keeps one row. Shaped as a v5-style UUID
 * (version and variant bits set) because ingestion rejects malformed uuids.
 */
export function deterministicUuid(seed: string): string {
  const hex = createHash("sha256").update(seed, "utf8").digest("hex").slice(0, 32).split("");
  hex[12] = "5";
  hex[16] = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  const h = hex.join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/** Whole nights between two YYYY-MM-DD dates, or undefined if either is unparseable. */
function nightsBetween(arrivalDate: string, departureDate: string): number | undefined {
  const arrival = Date.parse(`${arrivalDate}T00:00:00Z`);
  const departure = Date.parse(`${departureDate}T00:00:00Z`);
  if (Number.isNaN(arrival) || Number.isNaN(departure)) {
    return undefined;
  }
  return Math.round((departure - arrival) / 86_400_000);
}

function hasAnyIdentifier(tracking: BookingTrackingIdentifiers | undefined): boolean {
  if (!tracking) {
    return false;
  }
  return Boolean(tracking.gaClientId || tracking.fbp || tracking.fbc || tracking.gclid);
}

export function createServerConversionReporter(
  config: ServerConversionConfig,
  logger: ObservabilityLogger,
  fetchFn: FetchFn = (input, init) => fetch(input, init)
): ServerConversionReporter {
  const ga4Enabled = Boolean(config.ga4MeasurementId && config.ga4ApiSecret);
  const metaEnabled = Boolean(config.metaPixelId && config.metaCapiAccessToken);
  const posthogEnabled = Boolean(config.posthogProjectApiKey);
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  async function post(
    url: string,
    body: unknown,
    target: "ga4" | "meta" | "posthog",
    requestTimeoutMs: number = timeoutMs
  ): Promise<void> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), requestTimeoutMs);

    try {
      const response = await fetchFn(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!response.ok) {
        logger.warn("server_conversion_rejected", {
          target,
          statusCode: response.status,
        });
      }
    } finally {
      clearTimeout(timeout);
    }
  }

  function buildGa4Payload(spec: EventSpec, session: BookingSessionRecord): unknown {
    const params: Record<string, unknown> = {
      // Without a session_id GA4 opens a new session for the event and the
      // conversion is attributed to Direct/None instead of the original campaign.
      ...(session.tracking?.gaSessionId ? { session_id: session.tracking.gaSessionId } : {}),
      engagement_time_msec: 1,
      language: session.language,
      arrival_date: session.arrivalDate,
      departure_date: session.departureDate,
      guests: session.guests,
      ...(config.debug ? { debug_mode: true } : {}),
    };

    if (spec.includeValue && session.totalAmountCents != null && session.currency) {
      params.value = centsToDecimal(session.totalAmountCents);
      params.currency = session.currency;
      params.items = [
        {
          item_id: session.propertyId,
          quantity: 1,
          price: centsToDecimal(session.totalAmountCents),
        },
      ];
    }

    if (spec.ga4Name === "purchase") {
      // GA4 dedupes purchase on transaction_id, which is what makes it safe to
      // report from the capture path, the webhook and the reconciliation sweep.
      params.transaction_id = session.reservationPublicId;
    }

    return {
      client_id: session.tracking?.gaClientId,
      events: [{ name: spec.ga4Name, params }],
    };
  }

  function buildMetaPayload(
    spec: EventSpec,
    session: BookingSessionRecord,
    context: ConversionRequestContext
  ): unknown {
    const userData: Record<string, unknown> = {
      ...(session.guest?.email ? { em: [hashUserData(session.guest.email)] } : {}),
      ...(session.guest?.phone && hashPhone(session.guest.phone)
        ? { ph: [hashPhone(session.guest.phone)] }
        : {}),
      ...(session.guest?.firstName ? { fn: [hashUserData(session.guest.firstName)] } : {}),
      ...(session.guest?.lastName ? { ln: [hashUserData(session.guest.lastName)] } : {}),
      ...(session.guest?.country ? { country: [hashUserData(session.guest.country)] } : {}),
      ...(session.tracking?.fbp ? { fbp: session.tracking.fbp } : {}),
      ...(session.tracking?.fbc ? { fbc: session.tracking.fbc } : {}),
      ...(context.clientIpAddress ? { client_ip_address: context.clientIpAddress } : {}),
      ...(context.userAgent ? { client_user_agent: context.userAgent } : {}),
    };

    const customData: Record<string, unknown> = {
      content_type: "property",
      ...(session.propertyId ? { content_ids: [session.propertyId] } : {}),
      checkin_date: session.arrivalDate,
      checkout_date: session.departureDate,
      num_adults: session.guests,
    };

    if (spec.includeValue && session.totalAmountCents != null && session.currency) {
      customData.value = centsToDecimal(session.totalAmountCents);
      customData.currency = session.currency;
    }

    if (spec.metaName === "Purchase") {
      customData.order_id = session.reservationPublicId;
    }

    return {
      data: [
        {
          event_name: spec.metaName,
          event_time: Math.floor(Date.now() / 1000),
          // Collapses this with the pixel's event for the same action.
          event_id: spec.eventId(session),
          action_source: "website",
          ...(context.eventSourceUrl ? { event_source_url: context.eventSourceUrl } : {}),
          user_data: userData,
          custom_data: customData,
        },
      ],
      ...(config.metaTestEventCode ? { test_event_code: config.metaTestEventCode } : {}),
    };
  }

  async function report(
    spec: EventSpec,
    session: BookingSessionRecord,
    context: ConversionRequestContext
  ): Promise<void> {
    try {
      // Fails closed: anything other than an explicit true means the guest did
      // not accept marketing cookies, and nothing leaves the building.
      if (session.marketingConsent !== true) {
        return;
      }

      if (!hasAnyIdentifier(session.tracking)) {
        return;
      }

      const tasks: Promise<void>[] = [];

      if (ga4Enabled && session.tracking?.gaClientId) {
        const endpoint = config.debug ? GA4_DEBUG_ENDPOINT : GA4_ENDPOINT;
        const url = `${endpoint}?measurement_id=${encodeURIComponent(
          config.ga4MeasurementId as string
        )}&api_secret=${encodeURIComponent(config.ga4ApiSecret as string)}`;
        tasks.push(post(url, buildGa4Payload(spec, session), "ga4"));
      }

      if (metaEnabled) {
        const url = `https://graph.facebook.com/${META_API_VERSION}/${encodeURIComponent(
          config.metaPixelId as string
        )}/events?access_token=${encodeURIComponent(config.metaCapiAccessToken as string)}`;
        // Later steps may run on a staff or webhook request, so they rely on
        // what was stored at checkout; an explicit context is the live guest's.
        const metaContext = { ...session.conversionContext, ...context };
        tasks.push(post(url, buildMetaPayload(spec, session, metaContext), "meta"));
      }

      if (tasks.length === 0) {
        return;
      }

      const results = await Promise.allSettled(tasks);
      for (const result of results) {
        if (result.status === "rejected") {
          logger.warn("server_conversion_failed", {
            event: spec.ga4Name,
            bookingSessionId: session.id,
            error: result.reason instanceof Error ? result.reason.message : String(result.reason),
          });
        }
      }
    } catch (error) {
      // Reporting is never worth failing a booking over.
      logger.error("server_conversion_error", {
        event: spec.ga4Name,
        bookingSessionId: session.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  function buildPosthogPayload(session: BookingSessionRecord): unknown {
    const clientId = config.clientId;
    const nights = nightsBetween(session.arrivalDate, session.departureDate);
    // No PostHog distinct_id reaches the server today (the browser never sends
    // one), so the event gets its own stable id and no person profile. Funnels
    // cannot join it to the browser journey; counts and breakdowns still work.
    const distinctId = `server:${session.reservationPublicId}`;
    const insertId = deterministicUuid(
      `${clientId ?? ""}:${POSTHOG_BOOKING_CONFIRMED_EVENT}:${session.reservationPublicId}`
    );

    // Allow-listed on purpose: never spread the session, which holds the guest's
    // name, email and phone.
    const properties: Record<string, unknown> = {
      $insert_id: insertId,
      $process_person_profile: false,
      // The request comes from the Lambda's NAT address, not the guest's.
      $geoip_disable: true,
      $lib: "booking-api",
      reservation_public_id: session.reservationPublicId,
      ...(clientId ? { client_id: clientId } : {}),
      ...(session.propertyId ? { property_id: session.propertyId } : {}),
      ...(session.paymentMethod ? { payment_type: session.paymentMethod } : {}),
      ...(session.totalAmountCents != null ? { value_cents: session.totalAmountCents } : {}),
      ...(session.currency ? { currency: session.currency } : {}),
      language: session.language,
      ...(nights !== undefined ? { nights } : {}),
      guests: session.guests,
      arrival_date: session.arrivalDate,
      departure_date: session.departureDate,
      ...(session.source ? { source: session.source } : {}),
      // Only stored when the guest accepted marketing cookies; lets a booking be
      // matched to its GA4 user without any personal data.
      ...(session.marketingConsent === true && session.tracking?.gaClientId
        ? { ga_client_id: session.tracking.gaClientId }
        : {}),
    };

    return {
      api_key: config.posthogProjectApiKey,
      event: POSTHOG_BOOKING_CONFIRMED_EVENT,
      distinct_id: distinctId,
      // PostHog dedupes on (uuid, event, distinct_id, day of timestamp), so all
      // three must be identical however many paths report the booking.
      uuid: insertId,
      timestamp: session.confirmedAt ?? new Date().toISOString(),
      properties,
    };
  }

  async function reportBookingConfirmed(session: BookingSessionRecord): Promise<void> {
    if (!posthogEnabled) {
      return;
    }

    try {
      const host = (config.posthogHost?.trim() || DEFAULT_POSTHOG_HOST).replace(/\/+$/, "");
      await post(
        `${host}/i/v0/e/`,
        buildPosthogPayload(session),
        "posthog",
        config.posthogTimeoutMs ?? DEFAULT_POSTHOG_TIMEOUT_MS
      );
    } catch (error) {
      // Covers the timeout abort as well as network errors.
      logger.warn("server_conversion_failed", {
        target: "posthog",
        event: POSTHOG_BOOKING_CONFIRMED_EVENT,
        bookingSessionId: session.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return {
    reportSearch: (session, context = {}) => report(SEARCH, session, context),
    reportBeginCheckout: (session, context = {}) => report(BEGIN_CHECKOUT, session, context),
    reportAddPaymentInfo: (session, context = {}) => report(ADD_PAYMENT_INFO, session, context),
    reportPurchase: (session, context = {}) => report(PURCHASE, session, context),
    reportBookingConfirmed,
  };
}

export type ServerConversionEvent = "search" | "begin_checkout" | "add_payment_info" | "purchase";

/**
 * Call-site convenience wrapper. Booking routes should not have to know whether
 * conversion reporting is configured, so an absent config is simply a no-op and
 * nothing here ever rejects.
 */
export async function reportServerConversion(
  event: ServerConversionEvent,
  session: BookingSessionRecord,
  config: ServerConversionConfig | undefined,
  logger: ObservabilityLogger,
  context: ConversionRequestContext = {}
): Promise<void> {
  if (!config) {
    return;
  }

  const reporter = createServerConversionReporter(await withResolvedSecrets(config, logger), logger);

  switch (event) {
    case "search":
      return reporter.reportSearch(session, context);
    case "begin_checkout":
      return reporter.reportBeginCheckout(session, context);
    case "add_payment_info":
      return reporter.reportAddPaymentInfo(session, context);
    case "purchase":
      // A purchase is a confirmed booking: every confirmation path (PayPal
      // capture, PayPal webhook, reconciliation sweep, staff deposit confirm)
      // reports it here, so PostHog rides along. Run concurrently so it adds no
      // latency beyond the slower of the two; neither ever rejects.
      await Promise.all([
        reporter.reportPurchase(session, context),
        reporter.reportBookingConfirmed(session),
      ]);
      return;
  }
}
