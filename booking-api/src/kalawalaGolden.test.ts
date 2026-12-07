/**
 * Kalawala golden snapshots — the "nothing changed for Kalawala" proof for the
 * multi-client work (docs/multi-client/plan.md).
 *
 * Captures what Kalawala's guests, staff, Smoobu and PayPal actually receive
 * today, so every later refactor can show it reproduces them byte for byte:
 *
 *   1. Every email template, in every booking language.
 *   2. Kalawala's hard-wired catalog values: properties, listing and booking
 *      page paths, bank details, pet rules, cancellation constants, config
 *      defaults.
 *   3. Full flows through the real Lambda handler — PayPal (search → hold →
 *      order → capture → portal) and manual deposit (search → deposit hold →
 *      staff review page → staff confirm) — recording each HTTP response
 *      (status, headers, body), every outbound Smoobu/PayPal call (method,
 *      URL, body) and every email handed to SES.
 *
 * Random identifiers (uuids, KWL- reservation ids, quote ids, signed tokens)
 * are replaced with numbered placeholders in order of first appearance, so the
 * snapshots are deterministic while still showing which values are the same.
 *
 * If one of these snapshots changes, Kalawala's behaviour changed. Do not run
 * `jest -u` to make it pass unless the change to Kalawala is intended and
 * approved.
 */

import { createHash } from "crypto";
import { createBookingApiHandler } from "./app";
import { InMemoryBookingSessionRepository } from "./bookingSessions";
import type { BookingLanguage } from "./bookingSessions";
import {
  CANCELLATION_CUTOFF_HOURS,
  CHECK_IN_HOUR_COSTA_RICA,
  COSTA_RICA_UTC_OFFSET_HOURS,
  cancellationDeadlineIso,
} from "./cancellationPolicy";
import { loadConfig } from "./config";
import { buildBankInfo } from "./depositHandoff";
import {
  EmailTemplateInput,
  renderBookingConfirmedEmail,
  renderCancelledEmail,
  renderDepositConfirmedEmail,
  renderDepositHandoffEmail,
  renderDepositInstructionsEmail,
  renderDepositRejectedEmail,
  renderGuestCancellationEmail,
  renderHoldCreatedEmail,
  renderPaymentPendingEmail,
  renderStaffCancellationEmail,
  renderStaffCancellationRequestEmail,
  renderStaffDepositReviewEmail,
  renderStaffHelpRequestEmail,
} from "./emailTemplates";
import { bookPathForLanguage } from "./frontendLinks";
import { InMemoryHoldRepository } from "./holds";
import { InMemoryPaymentRepository } from "./payments";
import { InMemoryWebhookEventRepository } from "./paypalWebhooks";
import { InMemoryPortalSessionRepository } from "./portalSessions";
import { BOOKING_PROPERTIES, isPetFriendly, listingUrlForLanguage } from "./propertyCatalog";
import { StaticSecretProvider } from "./secrets";
import type { BookingApiConfig, LambdaHttpRequest } from "./types";

// ── SES capture ───────────────────────────────────────────────────────────────

const mockSentEmails: unknown[] = [];

jest.mock("@aws-sdk/client-ses", () => ({
  SESClient: class {
    async send(command: { input: unknown }): Promise<unknown> {
      mockSentEmails.push(command.input);
      return { MessageId: "golden-message" };
    }
  },
  SendEmailCommand: class {
    constructor(public readonly input: unknown) {}
  },
}));

// ── helpers ───────────────────────────────────────────────────────────────────

const LANGUAGES: BookingLanguage[] = ["en", "es", "de", "fr", "it", "pt", "he", "hi", "nl"];
const ORIGIN = "https://www.reservaskalawala.com";
const PORTAL_SECRET = "portal-session-secret-golden-snapshots";

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * Replaces random identifiers with stable placeholders, numbered per kind in
 * order of first appearance across the whole flow.
 */
function createNormalizer(): (value: unknown) => unknown {
  const seen = new Map<string, string>();
  const counters = new Map<string, number>();
  const patterns: Array<[string, RegExp]> = [
    ["token", /[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g],
    ["uuid", /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi],
    ["reservation", /KWL-[A-Z2-9]{8}/g],
    ["quote", /qt_[A-Za-z0-9_-]+/g],
  ];

  const placeholder = (kind: string, raw: string): string => {
    const existing = seen.get(raw);
    if (existing) return existing;
    const next = (counters.get(kind) ?? 0) + 1;
    counters.set(kind, next);
    const name = kind === "reservation" ? `KWL-<${next}>` : `<${kind}-${next}>`;
    seen.set(raw, name);
    return name;
  };

  const normalizeString = (input: string): string =>
    patterns.reduce((text, [kind, regex]) => text.replace(regex, (match) => placeholder(kind, match)), input);

  const walk = (value: unknown): unknown => {
    if (typeof value === "string") return normalizeString(value);
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, walk(v)]));
    }
    return value;
  };
  return walk;
}

function parseMaybeJson(text: string | undefined): unknown {
  if (text === undefined || text === "") return text;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

interface OutboundCall {
  method: string;
  url: string;
  body: unknown;
}

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** Smoobu and PayPal fakes; records every call so the snapshot shows exactly what each provider received. */
function createProviderFake(outbound: OutboundCall[]): typeof fetch {
  return (async (url: string | URL, init?: RequestInit) => {
    const parsed = new URL(url.toString());
    const method = init?.method ?? "GET";
    const rawBody = typeof init?.body === "string" ? init.body : undefined;
    outbound.push({ method, url: `${parsed.origin}${parsed.pathname}${parsed.search}`, body: parseMaybeJson(rawBody) });

    if (parsed.hostname === "login.smoobu.com") {
      if (parsed.pathname === "/booking/checkApartmentAvailability") {
        return jsonResp({
          availableApartments: [301061, 2946826],
          prices: { "301061": { price: 510, currency: "USD" }, "2946826": { price: 880, currency: "USD" } },
          errorMessages: {},
        });
      }
      if (parsed.pathname === "/api/reservations" && method === "POST") {
        return jsonResp({ id: 9900001 });
      }
      return jsonResp({});
    }

    if (parsed.hostname === "api-m.sandbox.paypal.com") {
      if (parsed.pathname === "/v1/oauth2/token") return jsonResp({ access_token: "pp-golden-token", expires_in: 3600 });
      if (parsed.pathname === "/v2/checkout/orders" && method === "POST") {
        return jsonResp({
          id: "GOLDEN-ORDER-001",
          status: "CREATED",
          links: [{ rel: "approve", href: "https://www.sandbox.paypal.com/checkoutnow?token=GOLDEN-ORDER-001", method: "GET" }],
        });
      }
      if (parsed.pathname.endsWith("/capture") || parsed.pathname.startsWith("/v2/checkout/orders/")) {
        return jsonResp({
          id: "GOLDEN-ORDER-001",
          status: "COMPLETED",
          purchase_units: [
            {
              payments: {
                captures: [{ id: "GOLDEN-CAP-001", status: "COMPLETED", amount: { currency_code: "USD", value: "510.00" } }],
              },
            },
          ],
        });
      }
    }

    return jsonResp({ detail: `golden: unexpected call to ${parsed.hostname}${parsed.pathname}` }, 500);
  }) as typeof fetch;
}

function createGoldenConfig(): BookingApiConfig {
  return {
    allowedOrigins: [ORIGIN],
    maxBodyBytes: 64 * 1024,
    secrets: new StaticSecretProvider({
      smoobuApiKey: "smoobu-secret-value",
      smoobuApiSecret: "smoobu-api-secret-value",
      smoobuWebhookSecret: "smoobu-webhook-secret-value",
      paypalClientId: "paypal-client-id-value",
      paypalClientSecret: "paypal-client-secret-value",
      paypalWebhookId: "paypal-webhook-id-value",
      bookingEncryptionKeyBase64: Buffer.alloc(32, 7).toString("base64"),
      portalSessionSecret: PORTAL_SECRET,
      rdsConnectionString: "postgres://booking_user:pw@db.test:5432/kalawala",
    }),
    smoobu: {
      baseUrl: "https://login.smoobu.com",
      customerId: 9,
      timeoutMs: 8_000,
      maxRetries: 0,
      baseBackoffMs: 250,
      maxBackoffMs: 2_000,
      maxRateLimitDelayMs: 60_000,
      holdChannelId: 70,
    },
    paypal: { baseUrl: "https://api-m.sandbox.paypal.com", timeoutMs: 10_000, orderReturnUrl: "", orderCancelUrl: "" },
    bookingSessions: new InMemoryBookingSessionRepository(),
    holds: new InMemoryHoldRepository(),
    payments: new InMemoryPaymentRepository(),
    webhookEvents: new InMemoryWebhookEventRepository(),
    portalSessions: new InMemoryPortalSessionRepository(),
    hold: { defaultTtlMinutes: 60, idempotencyTtlMinutes: 1440, staleIdempotencyLockSeconds: 120 },
    deposit: { holdTtlHours: 36, confirmTokenTtlHours: 168, staffConfirmBaseUrl: "https://api.golden.test/prod" },
    exchangeRate: { providerUrls: [] },
    abuseProtection: { enabled: false, captchaChallengesEnabled: false, maxTrackedBuckets: 100 },
    email: {
      fromAddress: "reservations@kalawala.com",
      region: "us-east-1",
      disabled: false,
      staffNotificationEmail: "staff@golden.test",
    },
    observability: { serviceName: "booking-api", environment: "test", logLevel: "silent", metricsEnabled: false },
  };
}

function event(
  method: string,
  path: string,
  options: { body?: unknown; rawBody?: string; headers?: Record<string, string> } = {}
): LambdaHttpRequest {
  const body = options.rawBody ?? (options.body === undefined ? undefined : JSON.stringify(options.body));
  return {
    version: "2.0",
    rawPath: path,
    headers: {
      origin: ORIGIN,
      "x-kalawala-device-id": "golden-device",
      ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
      ...options.headers,
    },
    ...(body !== undefined ? { body } : {}),
    requestContext: { http: { method, path, sourceIp: "203.0.113.77" } },
  };
}

/** Runs one step and returns everything observable about it. */
async function step(
  handler: ReturnType<typeof createBookingApiHandler>,
  request: LambdaHttpRequest,
  outbound: OutboundCall[]
): Promise<{ response: { statusCode: number; headers: unknown; body: unknown }; outbound: OutboundCall[]; emails: unknown[] }> {
  outbound.length = 0;
  mockSentEmails.length = 0;
  const response = await handler(request);
  return {
    response: {
      statusCode: response.statusCode,
      headers: Object.fromEntries(Object.entries(response.headers ?? {}).sort(([a], [b]) => a.localeCompare(b))),
      body: parseMaybeJson(response.body),
    },
    outbound: [...outbound],
    emails: [...mockSentEmails],
  };
}

const originalFetch = global.fetch;

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "queueMicrotask"] });
  jest.setSystemTime(new Date("2026-06-01T10:00:00Z"));
  mockSentEmails.length = 0;
});

afterEach(() => {
  jest.useRealTimers();
  global.fetch = originalFetch;
});

// ── 1. Emails ─────────────────────────────────────────────────────────────────

const RENDERERS: Record<string, (input: EmailTemplateInput) => { subject: string; html: string; text: string }> = {
  holdCreated: renderHoldCreatedEmail,
  paymentPending: renderPaymentPendingEmail,
  bookingConfirmed: renderBookingConfirmedEmail,
  cancelled: renderCancelledEmail,
  depositInstructions: renderDepositInstructionsEmail,
  depositConfirmed: renderDepositConfirmedEmail,
  depositRejected: renderDepositRejectedEmail,
  staffDepositReview: renderStaffDepositReviewEmail,
  guestCancellation: renderGuestCancellationEmail,
  staffCancellation: renderStaffCancellationEmail,
  staffHelpRequest: renderStaffHelpRequestEmail,
  staffCancellationRequest: renderStaffCancellationRequestEmail,
  depositHandoff: renderDepositHandoffEmail,
};

function emailInput(language: BookingLanguage): EmailTemplateInput {
  const geco = BOOKING_PROPERTIES.find((p) => p.slug === "Geco");
  return {
    language,
    guestFirstName: "Ana <Guest>",
    guestEmail: "ana@golden.test",
    guestPhone: "+506 8888 8888",
    reservationPublicId: "KWL-GOLDEN01",
    propertyName: "Geco",
    arrivalDate: "2099-08-01",
    departureDate: "2099-08-05",
    guests: 2,
    currency: "USD",
    totalAmountCents: 51000,
    holdExpiresAt: "2099-07-01T11:00:00.000Z",
    paypalOrderId: "GOLDEN-ORDER-001",
    paypalResumeUrl: `${ORIGIN}/en/book?bookingSessionId=golden`,
    paypalCaptureId: "GOLDEN-CAP-001",
    confirmedAt: "2099-07-01T10:30:00.000Z",
    cancellationReason: "guest_request",
    refundExpected: true,
    bankInfo: buildBankInfo(geco),
    depositUploadUrl: `${ORIGIN}/en/book?bookingSessionId=golden&depositAccessToken=t`,
    depositReceiptUrl: "https://receipts.golden.test/receipt.jpg",
    depositConfirmUrl: "https://api.golden.test/prod/api/staff/deposit-review/confirm-token",
    depositRejectUrl: "https://api.golden.test/prod/api/staff/deposit-review/reject-token",
    guestMessage: "Can we check in early? <b>thanks</b>",
    helpRequestType: "general",
  };
}

describe("Kalawala golden: emails", () => {
  for (const [name, render] of Object.entries(RENDERERS)) {
    test(`${name}: full English and Spanish output`, () => {
      expect({ en: render(emailInput("en")), es: render(emailInput("es")) }).toMatchSnapshot();
    });

    test(`${name}: every language, byte for byte`, () => {
      const hashes = Object.fromEntries(
        LANGUAGES.map((language) => {
          const rendered = render(emailInput(language));
          return [language, { subject: rendered.subject, html: sha256(rendered.html), text: sha256(rendered.text) }];
        })
      );
      expect(hashes).toMatchSnapshot();
    });
  }

  test("optional fields left out (fallbacks for contact, refunds, bank info)", () => {
    const minimal: EmailTemplateInput = {
      language: "en",
      guestFirstName: "Ana",
      guestEmail: "ana@golden.test",
      reservationPublicId: "KWL-GOLDEN02",
      propertyName: "Delfin",
      arrivalDate: "2099-08-01",
      departureDate: "2099-08-05",
      guests: 3,
    };
    const hashes = Object.fromEntries(
      Object.entries(RENDERERS).map(([name, render]) => {
        const rendered = render(minimal);
        return [name, { subject: rendered.subject, html: sha256(rendered.html), text: sha256(rendered.text) }];
      })
    );
    expect(hashes).toMatchSnapshot();
  });
});

// ── 2. Catalog and hard-wired values ──────────────────────────────────────────

describe("Kalawala golden: catalog and settings", () => {
  test("properties", () => {
    expect(BOOKING_PROPERTIES).toMatchSnapshot();
  });

  test("per-property derived values", () => {
    expect(
      BOOKING_PROPERTIES.map((property) => ({
        slug: property.slug,
        petFriendly: isPetFriendly(property),
        bankInfo: buildBankInfo(property),
        listingUrls: Object.fromEntries(LANGUAGES.map((language) => [language, listingUrlForLanguage(property.slug, language)])),
      }))
    ).toMatchSnapshot();
  });

  test("booking page paths and fallback bank info", () => {
    expect({
      bookPaths: Object.fromEntries(LANGUAGES.map((language) => [language, bookPathForLanguage(language)])),
      bankInfoForUnknownProperty: buildBankInfo(undefined),
    }).toMatchSnapshot();
  });

  test("cancellation policy constants", () => {
    expect({
      CANCELLATION_CUTOFF_HOURS,
      CHECK_IN_HOUR_COSTA_RICA,
      COSTA_RICA_UTC_OFFSET_HOURS,
      deadlineFor20990801: cancellationDeadlineIso("2099-08-01"),
    }).toMatchSnapshot();
  });

  test("config defaults with an empty environment", () => {
    const savedEnv = process.env;
    process.env = { NODE_ENV: "test" };
    try {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { secrets, ...rest } = loadConfig();
      expect(JSON.parse(JSON.stringify(rest))).toMatchSnapshot();
    } finally {
      process.env = savedEnv;
    }
  });
});

// ── 3. Flows through the real handler ────────────────────────────────────────

describe("Kalawala golden: flows", () => {
  test("PayPal: search → hold → order → capture → portal login → reservation", async () => {
    const outbound: OutboundCall[] = [];
    global.fetch = createProviderFake(outbound);
    const handler = createBookingApiHandler(createGoldenConfig());
    const normalize = createNormalizer();
    const steps: Record<string, unknown> = {};

    const search = await step(
      handler,
      event("POST", "/api/search", {
        body: { arrivalDate: "2099-08-01", departureDate: "2099-08-05", guests: 2, language: "en", source: "booking_page" },
      }),
      outbound
    );
    steps.search = search;
    const { bookingSessionId, quoteId } = search.response.body as { bookingSessionId: string; quoteId: string };
    const geco = BOOKING_PROPERTIES.find((p) => p.slug === "Geco")!;

    const hold = await step(
      handler,
      event("POST", "/api/holds", {
        body: {
          quoteId,
          bookingSessionId,
          propertyId: geco.propertyId,
          paymentMethod: "paypal",
          language: "en",
          guest: {
            firstName: "Ana",
            lastName: "Golden",
            email: "ana@golden.test",
            phone: "+50688888888",
            country: "CR",
            message: "Arriving late",
          },
          portalPassword: "golden-portal-password",
          termsAccepted: true,
        },
        headers: { "idempotency-key": "golden-hold-idem-key-0001" },
      }),
      outbound
    );
    steps.hold = hold;
    const reservationPublicId = (hold.response.body as { booking: { reservationPublicId: string } }).booking
      .reservationPublicId;

    steps.order = await step(
      handler,
      event("POST", `/api/bookings/${bookingSessionId}/paypal/create-order`, {
        headers: { "idempotency-key": "golden-order-idem-key-0001" },
      }),
      outbound
    );

    steps.capture = await step(
      handler,
      event("POST", `/api/bookings/${bookingSessionId}/paypal/capture`, {
        body: { paypalOrderId: "GOLDEN-ORDER-001" },
        headers: { "idempotency-key": "golden-capture-idem-key-0001" },
      }),
      outbound
    );

    const login = await step(
      handler,
      event("POST", "/api/portal/login", {
        body: { reservationPublicId, password: "golden-portal-password", language: "en" },
      }),
      outbound
    );
    steps.login = login;
    const token = (login.response.body as { token?: string; sessionToken?: string }).token ??
      (login.response.body as { sessionToken?: string }).sessionToken;

    steps.reservation = await step(
      handler,
      event("GET", `/api/portal/reservation/${reservationPublicId}`, {
        headers: { authorization: `Bearer ${token ?? "missing"}` },
      }),
      outbound
    );

    expect(normalize(steps)).toMatchSnapshot();
  });

  test("Deposit: search → deposit hold → staff review page → staff confirm", async () => {
    const outbound: OutboundCall[] = [];
    global.fetch = createProviderFake(outbound);
    const handler = createBookingApiHandler(createGoldenConfig());
    const normalize = createNormalizer();
    const steps: Record<string, unknown> = {};

    const search = await step(
      handler,
      event("POST", "/api/search", {
        body: { arrivalDate: "2099-08-01", departureDate: "2099-08-05", guests: 2, language: "es", source: "booking_page" },
      }),
      outbound
    );
    steps.search = search;
    const { bookingSessionId, quoteId } = search.response.body as { bookingSessionId: string; quoteId: string };
    const delfin = BOOKING_PROPERTIES.find((p) => p.slug === "Delfin")!;

    const hold = await step(
      handler,
      event("POST", "/api/deposit-holds", {
        body: {
          quoteId,
          bookingSessionId,
          propertyId: delfin.propertyId,
          language: "es",
          guest: { firstName: "Ana", lastName: "Golden", email: "ana@golden.test", phone: "+50688888888", country: "CR" },
          portalPassword: "golden-portal-password",
          termsAccepted: true,
          withPet: false,
        },
        headers: { "idempotency-key": "golden-deposit-idem-key-0001" },
      }),
      outbound
    );
    steps.depositHold = hold;

    // The staff email carries the signed confirm link; follow it like staff would.
    const staffEmail = JSON.stringify(hold.emails);
    const confirmMatch = /\/api\/staff\/deposit-review\/([A-Za-z0-9_.-]+)/.exec(staffEmail);
    const confirmToken = confirmMatch?.[1] ?? "missing";

    steps.staffReviewPage = await step(
      handler,
      event("GET", `/api/staff/deposit-review/${confirmToken}`, { headers: { origin: "" } }),
      outbound
    );

    steps.staffConfirm = await step(
      handler,
      event("POST", "/api/staff/deposit-review", {
        rawBody: `token=${encodeURIComponent(confirmToken)}`,
        headers: { "content-type": "application/x-www-form-urlencoded", origin: "" },
      }),
      outbound
    );

    expect(normalize(steps)).toMatchSnapshot();
  });
});
