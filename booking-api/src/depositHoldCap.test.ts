/**
 * A deposit hold needs no payment and takes the dates off sale on every
 * channel, so one caller could block the whole calendar for free. These tests
 * pin the two limits on holds that are still waiting for a transfer: per guest
 * email, and for the client as a whole (depositHolds.ts).
 */

import { createBookingApiHandler } from "./app";
import { InMemoryBookingSessionRepository } from "./bookingSessions";
import { InMemoryHoldRepository } from "./holds";
import { StaticSecretProvider } from "./secrets";
import { issueSignedToken } from "./signedTokens";
import { BookingApiConfig, LambdaHttpRequest } from "./types";

const PORTAL_SECRET = "portal-session-secret-for-deposit-cap-tests";

let bookingSessions: InMemoryBookingSessionRepository;
let config: BookingApiConfig;
let handler: ReturnType<typeof createBookingApiHandler>;
let logged: string[];
let attempt = 0;

function createTestConfig(): BookingApiConfig {
  bookingSessions = new InMemoryBookingSessionRepository();
  return {
    allowedOrigins: ["https://kalawala.test"],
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
      rdsConnectionString: "postgres://booking_user:pw@db.example.com:5432/kalawala",
    }),
    smoobu: {
      baseUrl: "https://login.smoobu.com",
      customerId: 9,
      timeoutMs: 8_000,
      maxRetries: 0,
      baseBackoffMs: 250,
      maxBackoffMs: 2_000,
      maxRateLimitDelayMs: 60_000,
      holdChannelId: 11,
    },
    paypal: { baseUrl: "https://api-m.sandbox.paypal.com", timeoutMs: 10_000, orderReturnUrl: "", orderCancelUrl: "" },
    bookingSessions,
    holds: new InMemoryHoldRepository(),
    hold: { defaultTtlMinutes: 60, idempotencyTtlMinutes: 1440, staleIdempotencyLockSeconds: 120 },
    deposit: {
      holdTtlHours: 48,
      confirmTokenTtlHours: 168,
      staffConfirmBaseUrl: "https://kalawala.test-api/prod",
      maxOpenHolds: 4,
      maxOpenHoldsPerEmail: 2,
    },
    abuseProtection: { enabled: false, captchaChallengesEnabled: false, maxTrackedBuckets: 100 },
    email: { fromAddress: "test@kalawala.com", region: "us-east-1", disabled: true },
    observability: { serviceName: "booking-api", environment: "test", logLevel: "error", metricsEnabled: false },
  };
}

const originalFetch = global.fetch;
let errorSpy: jest.SpyInstance;

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

beforeEach(() => {
  config = createTestConfig();
  handler = createBookingApiHandler(config);
  logged = [];
  errorSpy = jest.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  });
  let reservationId = 500_000;
  global.fetch = jest.fn(async (url: string | URL, init?: RequestInit) => {
    const { hostname, pathname } = new URL(url.toString());
    const method = init?.method ?? "GET";
    if (hostname === "login.smoobu.com") {
      if (pathname === "/booking/checkApartmentAvailability") {
        return jsonResp({
          availableApartments: [301061],
          prices: { "301061": { price: 510, currency: "USD" } },
          errorMessages: {},
        });
      }
      if (pathname === "/api/reservations" && method === "POST") {
        reservationId += 1;
        return jsonResp({ id: reservationId });
      }
      if (pathname.startsWith("/api/reservations/") && method === "DELETE") {
        return jsonResp({ success: true });
      }
    }
    return jsonResp({ detail: "unexpected" }, 500);
  }) as typeof fetch;
});

afterEach(() => {
  global.fetch = originalFetch;
  errorSpy.mockRestore();
});

function post(path: string, body: unknown, headers: Record<string, string> = {}): LambdaHttpRequest {
  return {
    version: "2.0",
    rawPath: path,
    headers: { "content-type": "application/json", origin: "https://kalawala.test", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
    requestContext: { http: { method: "POST", path, sourceIp: "203.0.113.40" } },
  };
}

/** One deposit-hold attempt on its own dates, so holds never collide with each other. */
async function requestDepositHold(email: string, idempotencyKey?: string) {
  attempt += 1;
  const month = String((attempt % 12) + 1).padStart(2, "0");
  const year = 2090 + Math.floor(attempt / 12);
  const search = JSON.parse(
    (
      await handler(
        post("/api/search", { arrivalDate: `${year}-${month}-10`, departureDate: `${year}-${month}-14`, guests: 2, language: "en" })
      )
    ).body
  );
  const key = idempotencyKey ?? `idem-deposit-cap-${String(attempt).padStart(6, "0")}`;
  const body = {
    quoteId: search.quoteId,
    bookingSessionId: search.bookingSessionId,
    propertyId: search.properties[0].propertyId,
    guest: { firstName: "Ana", lastName: "Mora", email, phone: "+50688888888" },
    termsAccepted: true,
  };
  const response = await handler(post("/api/deposit-holds", body, { "idempotency-key": key }));
  return { response, body, key, parsed: JSON.parse(response.body) };
}

it("lets one guest hold up to the per-email limit, then refuses the next", async () => {
  expect((await requestDepositHold("ana@example.com")).response.statusCode).toBe(200);
  // Counted whatever the capitals: it is the same inbox.
  expect((await requestDepositHold("Ana@Example.com")).response.statusCode).toBe(200);

  const third = await requestDepositHold("ana@example.com");
  expect(third.response.statusCode).toBe(409);
  expect(third.parsed.error.code).toBe("too_many_pending_deposit_bookings");

  // Another guest is not affected.
  expect((await requestDepositHold("luis@example.com")).response.statusCode).toBe(200);
});

it("calls nothing in Smoobu and creates nothing locally when a hold is refused", async () => {
  await requestDepositHold("ana@example.com");
  await requestDepositHold("ana@example.com");
  const smoobuCallsBefore = (global.fetch as jest.Mock).mock.calls.length;

  const refused = await requestDepositHold("ana@example.com");

  expect(refused.response.statusCode).toBe(409);
  // Only the search's availability call: no recheck, no reservation.
  const calls = (global.fetch as jest.Mock).mock.calls.slice(smoobuCallsBefore).map(([url]) => new URL(String(url)).pathname);
  expect(calls).not.toContain("/api/reservations");
  expect((await bookingSessions.getById(refused.body.bookingSessionId))?.status).toBe("quoted");
});

it("stops every guest at the client-wide ceiling and raises an alert", async () => {
  for (let i = 0; i < 4; i++) {
    expect((await requestDepositHold(`guest${i}@example.com`)).response.statusCode).toBe(200);
  }

  const fifth = await requestDepositHold("someone-new@example.com");
  expect(fifth.response.statusCode).toBe(409);
  expect(fifth.parsed.error.code).toBe("deposit_bookings_paused");
  expect(fifth.parsed.error.message).toContain("pay by card");
  expect(logged.join("\n")).toContain('"alertName":"deposit_hold_cap_reached"');
});

it("frees a place as soon as staff confirm or reject a hold", async () => {
  const holds = [];
  for (let i = 0; i < 4; i++) {
    holds.push(await requestDepositHold(`guest${i}@example.com`));
  }
  expect((await requestDepositHold("late@example.com")).response.statusCode).toBe(409);

  const { bookingSessionId, reservationPublicId } = holds[0].parsed.booking;
  const token = issueSignedToken(
    { bookingSessionId, reservationPublicId, purpose: "deposit_reject", ttlSeconds: 3600 },
    PORTAL_SECRET
  );
  const reject = await handler({
    version: "2.0",
    rawPath: "/api/staff/deposit-review",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: `token=${encodeURIComponent(token)}`,
    requestContext: { http: { method: "POST", path: "/api/staff/deposit-review", sourceIp: "203.0.113.41" } },
  });
  expect(reject.statusCode).toBe(200);

  expect((await requestDepositHold("late@example.com")).response.statusCode).toBe(200);
});

it("does not count a hold that has run past its expiry", async () => {
  const first = await requestDepositHold("ana@example.com");
  await requestDepositHold("ana@example.com");
  expect((await requestDepositHold("ana@example.com")).response.statusCode).toBe(409);

  const session = await bookingSessions.getById(first.parsed.booking.bookingSessionId);
  // The expiry worker has not swept it yet, but its time is up.
  Object.assign(session as object, { expiresAt: new Date(Date.now() - 60_000).toISOString() });

  expect((await requestDepositHold("ana@example.com")).response.statusCode).toBe(200);
});

it("replays a hold that already succeeded, even with the ceiling since reached", async () => {
  const first = await requestDepositHold("guest0@example.com");
  for (let i = 1; i < 4; i++) {
    await requestDepositHold(`guest${i}@example.com`);
  }

  // The guest's browser retries the very same request (same key, same body).
  const replay = await handler(post("/api/deposit-holds", first.body, { "idempotency-key": first.key }));

  expect(replay.statusCode).toBe(200);
  expect(JSON.parse(replay.body).booking.reservationPublicId).toBe(first.parsed.booking.reservationPublicId);
});

// ─── Card holds (PayPal / Tilopay) ──────────────────────────────────────────
//
// A card hold is free too, and a script can renew one as it lapses.

async function requestCardHold(email: string) {
  attempt += 1;
  const month = String((attempt % 12) + 1).padStart(2, "0");
  const year = 2090 + Math.floor(attempt / 12);
  const search = JSON.parse(
    (
      await handler(
        post("/api/search", { arrivalDate: `${year}-${month}-10`, departureDate: `${year}-${month}-14`, guests: 2, language: "en" })
      )
    ).body
  );
  const response = await handler(
    post(
      "/api/holds",
      {
        quoteId: search.quoteId,
        bookingSessionId: search.bookingSessionId,
        propertyId: search.properties[0].propertyId,
        paymentMethod: "paypal",
        guest: { firstName: "Ana", lastName: "Mora", email, phone: "+50688888888" },
        termsAccepted: true,
      },
      { "idempotency-key": `idem-card-cap-${String(attempt).padStart(6, "0")}` }
    )
  );
  return { response, parsed: JSON.parse(response.body) };
}

describe("card holds", () => {
  beforeEach(() => {
    config.hold = { ...config.hold, maxOpenCardHolds: 3, maxOpenCardHoldsPerEmail: 2 };
    handler = createBookingApiHandler(config);
  });

  it("lets one guest hold up to the per-email limit, then refuses the next", async () => {
    expect((await requestCardHold("ana@example.com")).response.statusCode).toBe(200);
    expect((await requestCardHold("ana@example.com")).response.statusCode).toBe(200);

    const third = await requestCardHold("ANA@example.com");
    expect(third.response.statusCode).toBe(409);
    expect(third.parsed.error.code).toBe("too_many_pending_card_bookings");
  });

  it("stops every guest at the client-wide ceiling and raises an alert", async () => {
    for (let i = 0; i < 3; i++) {
      expect((await requestCardHold(`guest${i}@example.com`)).response.statusCode).toBe(200);
    }

    const fourth = await requestCardHold("someone-new@example.com");
    expect(fourth.response.statusCode).toBe(409);
    expect(fourth.parsed.error.code).toBe("card_bookings_paused");
    expect(logged.join("\n")).toContain('"alertName":"card_hold_cap_reached"');
  });

  it("counts card and deposit holds apart, so a full card ceiling leaves bank transfer open", async () => {
    for (let i = 0; i < 3; i++) {
      await requestCardHold(`guest${i}@example.com`);
    }
    expect((await requestCardHold("late@example.com")).response.statusCode).toBe(409);

    expect((await requestDepositHold("late@example.com")).response.statusCode).toBe(200);
  });

  it("frees a place when a card hold runs out", async () => {
    const holds = [];
    for (let i = 0; i < 3; i++) {
      holds.push(await requestCardHold(`guest${i}@example.com`));
    }
    const session = await bookingSessions.getById(holds[0].parsed.booking.bookingSessionId);
    Object.assign(session as object, { expiresAt: new Date(Date.now() - 60_000).toISOString() });

    expect((await requestCardHold("late@example.com")).response.statusCode).toBe(200);
  });
});
