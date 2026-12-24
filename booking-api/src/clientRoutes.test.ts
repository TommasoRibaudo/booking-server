/**
 * Client routes (Phase 2, PR 6): `/api/c/:client/...` through the real Lambda
 * handler.
 *
 * - With no client enabled (prod today), nothing about Kalawala changes, and
 *   `/api/c/...` answers exactly what it answered before.
 * - With a second client enabled, its routes use its own origins, secrets,
 *   token keys, properties and repositories. Credentials, tokens and ids from
 *   one client never work on the other.
 */

import { createBookingApiHandler } from "./app";
import { InMemoryBookingSessionRepository } from "./bookingSessions";
import { apiBasePath, enabledClients } from "./clientConfig";
import { runForEachClient } from "./clientJobs";
import { kalawalaClient } from "./clients/kalawala";
import type { ClientConfig } from "./clients/types";
import { StaticClientSecretEntry } from "./clientSecrets";
import { buildStaffActionUrl } from "./depositHolds";
import { InMemoryHoldRepository } from "./holds";
import { createObservability } from "./observability";
import { InMemoryPaymentRepository } from "./payments";
import { InMemoryWebhookEventRepository } from "./paypalWebhooks";
import { InMemoryPortalSessionRepository, issuePortalSessionToken } from "./portalSessions";
import type { BookingProperty } from "./propertyCatalog";
import { StaticSecretProvider } from "./secrets";
import { issueSignedToken } from "./signedTokens";
import type { ApiResponse, BookingApiConfig, LambdaHttpRequest, ObservabilityLogger } from "./types";

const KALAWALA_ORIGIN = "https://kalawala.test";
const ACME_ORIGIN = "https://acme.test";
const KALAWALA_PORTAL_SECRET = "kalawala-portal-secret-for-client-routes";
const KALAWALA_WEBHOOK_SECRET = "kalawala-smoobu-webhook-secret-value";

const ACME_SECRETS = {
  smoobuApiKey: "acme-smoobu-api-key-value",
  smoobuApiSecret: "acme-smoobu-api-secret-value",
  smoobuWebhookSecret: "acme-smoobu-webhook-secret-value",
  paypalClientId: "acme-paypal-client-id-value",
  paypalClientSecret: "acme-paypal-client-secret-value",
  paypalWebhookId: "acme-paypal-webhook-id-value",
  portalSessionSecret: "acme-portal-secret-for-client-routes",
};

const acmeProperty: BookingProperty = {
  propertyId: "00000000-0000-4000-8000-00000000a001",
  smoobuApartmentId: 990001,
  slug: "acme1",
  name: "Casa Acme",
  guestCapacity: 4,
  thumbnailUrl: "https://example.test/acme.jpg",
  amenities: [],
};

const acmeClient: ClientConfig = {
  ...kalawalaClient,
  id: "acme",
  name: "Acme Stays",
  properties: [acmeProperty],
  reservationPrefix: "ACM",
  tokens: { portalType: "ACM-portal", signedType: "ACM-signed", signedKeyLabel: "acm-signed-token-v1" },
  settings: {
    allowedOrigins: [ACME_ORIGIN],
    smoobu: { customerId: 4242, holdChannelId: 11 },
    email: { fromAddress: "bookings@acme.test" },
  },
};

const REGISTRY = [kalawalaClient, acmeClient];

function baseConfig(enabledClientIds?: string[]): BookingApiConfig {
  return {
    allowedOrigins: [KALAWALA_ORIGIN],
    maxBodyBytes: 64 * 1024,
    ...(enabledClientIds ? { enabledClientIds } : {}),
    secrets: new StaticSecretProvider({
      smoobuApiKey: "kalawala-smoobu-api-key-value",
      smoobuApiSecret: "kalawala-smoobu-api-secret-value",
      smoobuWebhookSecret: KALAWALA_WEBHOOK_SECRET,
      paypalClientId: "kalawala-paypal-client-id-value",
      paypalClientSecret: "kalawala-paypal-client-secret-value",
      paypalWebhookId: "kalawala-paypal-webhook-id-value",
      bookingEncryptionKeyBase64: Buffer.alloc(32, 7).toString("base64"),
      portalSessionSecret: KALAWALA_PORTAL_SECRET,
      rdsConnectionString: "postgres://booking_user:pw@db.example.com:5432/booking",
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
    bookingSessions: new InMemoryBookingSessionRepository(),
    holds: new InMemoryHoldRepository(),
    payments: new InMemoryPaymentRepository(),
    webhookEvents: new InMemoryWebhookEventRepository(),
    portalSessions: new InMemoryPortalSessionRepository(),
    hold: { defaultTtlMinutes: 60, idempotencyTtlMinutes: 1440, staleIdempotencyLockSeconds: 120 },
    deposit: { holdTtlHours: 48, confirmTokenTtlHours: 168, staffConfirmBaseUrl: "https://api.test/prod" },
    abuseProtection: { enabled: false, captchaChallengesEnabled: false, maxTrackedBuckets: 100 },
    email: { fromAddress: "test@kalawala.com", region: "us-east-1", disabled: true },
    observability: { serviceName: "booking-api", environment: "test", logLevel: "silent", metricsEnabled: false },
  };
}

interface Setup {
  base: BookingApiConfig;
  acmeSessions: InMemoryBookingSessionRepository;
  handler: ReturnType<typeof createBookingApiHandler>;
}

function setup(enabledClientIds?: string[]): Setup {
  const base = baseConfig(enabledClientIds);
  const acmeSessions = new InMemoryBookingSessionRepository();
  const handler = createBookingApiHandler(base, {
    clients: REGISTRY,
    clientSecretEntries: { acme: new StaticClientSecretEntry(ACME_SECRETS) },
    clientConfigOverrides: {
      acme: {
        bookingSessions: acmeSessions,
        holds: new InMemoryHoldRepository(),
        payments: new InMemoryPaymentRepository(),
        webhookEvents: new InMemoryWebhookEventRepository(),
        portalSessions: new InMemoryPortalSessionRepository(),
      },
    },
  });
  return { base, acmeSessions, handler };
}

function event(
  method: string,
  path: string,
  options: { origin?: string; headers?: Record<string, string>; body?: unknown; query?: Record<string, string> } = {}
): LambdaHttpRequest {
  return {
    version: "2.0",
    rawPath: path,
    ...(options.query ? { queryStringParameters: options.query } : {}),
    headers: {
      ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(options.origin ? { origin: options.origin } : {}),
      ...options.headers,
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    requestContext: { http: { method, path, sourceIp: "203.0.113.50" } },
  };
}

function bodyOf(response: ApiResponse): Record<string, unknown> {
  return JSON.parse(response.body ?? "{}");
}

/** Drops the per-request correlation id so two responses can be compared. */
function comparable(response: ApiResponse): unknown {
  const { "X-Correlation-Id": _id, ...headers } = response.headers ?? {};
  const { correlationId: _cid, ...error } = (bodyOf(response).error ?? {}) as Record<string, unknown>;
  return { statusCode: response.statusCode, headers, error };
}

async function seedSession(repo: InMemoryBookingSessionRepository): Promise<{ id: string; reservationPublicId: string }> {
  const session = await repo.createQuotedSession({
    arrivalDate: "2099-06-10",
    departureDate: "2099-06-14",
    guests: 2,
    language: "en",
  });
  return { id: session.id, reservationPublicId: session.reservationPublicId };
}

describe("no client enabled (prod today)", () => {
  it("answers /api/c/... exactly as before: Kalawala's 404", async () => {
    const { handler } = setup();
    const before = await handler(event("GET", "/api/no-such-route", { origin: KALAWALA_ORIGIN }));
    for (const path of ["/api/c/acme/health", "/api/c/kalawala/health", "/api/c/acme/search"]) {
      const response = await handler(event("GET", path, { origin: KALAWALA_ORIGIN }));
      expect(comparable(response)).toEqual(comparable(before));
      expect(bodyOf(response)).toMatchObject({ error: { code: "not_found" } });
    }
  });

  it("serves Kalawala's routes unchanged", async () => {
    const { handler } = setup();
    const response = await handler(event("GET", "/api/health", { origin: KALAWALA_ORIGIN }));
    expect(response.statusCode).toBe(200);
    expect(response.headers?.["Access-Control-Allow-Origin"]).toBe(KALAWALA_ORIGIN);
  });
});

describe("a second client enabled", () => {
  it("serves the client on /api/c/<id>/... and Kalawala on /api/...", async () => {
    const { handler } = setup(["acme"]);
    expect((await handler(event("GET", "/api/c/acme/health"))).statusCode).toBe(200);
    expect((await handler(event("GET", "/api/health"))).statusCode).toBe(200);
  });

  it("never serves Kalawala under /api/c/kalawala, and ignores clients not enabled", async () => {
    const { handler } = setup(["acme", "kalawala", "ghost"]);
    expect((await handler(event("GET", "/api/c/kalawala/health"))).statusCode).toBe(404);
    expect((await handler(event("GET", "/api/c/ghost/health"))).statusCode).toBe(404);
  });

  it("allows each client's own origin only", async () => {
    const { handler } = setup(["acme"]);
    const acmePreflight = await handler(event("OPTIONS", "/api/c/acme/search", { origin: ACME_ORIGIN }));
    expect(acmePreflight.headers?.["Access-Control-Allow-Origin"]).toBe(ACME_ORIGIN);
    const kalawalaOnAcme = await handler(event("OPTIONS", "/api/c/acme/search", { origin: KALAWALA_ORIGIN }));
    expect(kalawalaOnAcme.headers?.["Access-Control-Allow-Origin"]).toBeUndefined();
    const acmeOnKalawala = await handler(event("OPTIONS", "/api/search", { origin: ACME_ORIGIN }));
    expect(acmeOnKalawala.headers?.["Access-Control-Allow-Origin"]).toBeUndefined();
    const kalawalaPreflight = await handler(event("OPTIONS", "/api/search", { origin: KALAWALA_ORIGIN }));
    expect(kalawalaPreflight.headers?.["Access-Control-Allow-Origin"]).toBe(KALAWALA_ORIGIN);
  });

  it("finds only the client's own properties", async () => {
    const { handler } = setup(["acme"]);
    const kalawalaSlugOnAcme = await handler(event("GET", "/api/c/acme/calendar/geco", { query: { month: "2027-01" } }));
    expect(kalawalaSlugOnAcme.statusCode).toBe(404);
    expect(bodyOf(kalawalaSlugOnAcme)).toMatchObject({ error: { code: "property_not_found" } });
    const acmeSlugOnKalawala = await handler(event("GET", "/api/calendar/acme1", { query: { month: "2027-01" } }));
    expect(acmeSlugOnKalawala.statusCode).toBe(404);
  });

  it("lists only the client's own homes", async () => {
    const { handler } = setup(["acme"]);
    const acme = bodyOf(await handler(event("GET", "/api/c/acme/properties", { origin: ACME_ORIGIN })));
    expect((acme.properties as { slug: string }[]).map((p) => p.slug)).toEqual(["acme1"]);
    const kalawala = bodyOf(await handler(event("GET", "/api/properties", { origin: KALAWALA_ORIGIN })));
    expect((kalawala.properties as { slug: string }[]).map((p) => p.slug)).not.toContain("acme1");
  });

  it("checks Smoobu webhooks against the client's own secret", async () => {
    const { handler } = setup(["acme"]);
    const body = { action: "updateRates", data: {} };
    const kalawalaSecretOnAcme = await handler(
      event("POST", "/api/c/acme/webhooks/smoobu", { body, headers: { "x-smoobu-webhook-secret": KALAWALA_WEBHOOK_SECRET } })
    );
    expect(kalawalaSecretOnAcme.statusCode).toBe(401);
    const acmeSecretOnKalawala = await handler(
      event("POST", "/api/webhooks/smoobu", { body, headers: { "x-smoobu-webhook-secret": ACME_SECRETS.smoobuWebhookSecret } })
    );
    expect(acmeSecretOnKalawala.statusCode).toBe(401);
    const acmeOnAcme = await handler(
      event("POST", "/api/c/acme/webhooks/smoobu", { body, headers: { "x-smoobu-webhook-secret": ACME_SECRETS.smoobuWebhookSecret } })
    );
    expect(acmeOnAcme.statusCode).toBe(200);
  });

  it("rejects a Kalawala portal token on the client's portal, even for a real Kalawala booking", async () => {
    const { base, handler } = setup(["acme"]);
    const kalawalaSession = await seedSession(base.bookingSessions as InMemoryBookingSessionRepository);
    const token = issuePortalSessionToken(kalawalaSession.reservationPublicId, KALAWALA_PORTAL_SECRET);
    const response = await handler(
      event("GET", `/api/c/acme/portal/reservation/${kalawalaSession.reservationPublicId}`, {
        headers: { authorization: `Bearer ${token}` },
      })
    );
    expect(response.statusCode).toBe(401);
  });

  it("rejects the client's portal token on Kalawala's portal", async () => {
    const { acmeSessions, handler } = setup(["acme"]);
    const acmeSession = await seedSession(acmeSessions);
    const token = issuePortalSessionToken(
      acmeSession.reservationPublicId,
      ACME_SECRETS.portalSessionSecret,
      undefined,
      acmeClient.tokens
    );
    const response = await handler(
      event("GET", `/api/portal/reservation/${acmeSession.reservationPublicId}`, {
        headers: { authorization: `Bearer ${token}` },
      })
    );
    expect(response.statusCode).toBe(401);
  });

  it("rejects staff links across clients in both directions", async () => {
    const { base, acmeSessions, handler } = setup(["acme"]);
    const kalawalaSession = await seedSession(base.bookingSessions as InMemoryBookingSessionRepository);
    const acmeSession = await seedSession(acmeSessions);
    const kalawalaToken = issueSignedToken(
      { bookingSessionId: kalawalaSession.id, reservationPublicId: kalawalaSession.reservationPublicId, purpose: "deposit_confirm", ttlSeconds: 600 },
      KALAWALA_PORTAL_SECRET
    );
    const acmeToken = issueSignedToken(
      { bookingSessionId: acmeSession.id, reservationPublicId: acmeSession.reservationPublicId, purpose: "deposit_confirm", ttlSeconds: 600 },
      ACME_SECRETS.portalSessionSecret,
      undefined,
      acmeClient.tokens
    );
    expect((await handler(event("GET", `/api/c/acme/staff/deposit-review/${kalawalaToken}`))).statusCode).toBe(401);
    expect((await handler(event("GET", `/api/staff/deposit-review/${acmeToken}`))).statusCode).toBe(401);
  });

  it("sends staff to the client's own review route; Kalawala's links are unchanged", () => {
    const session = { id: "s1", reservationPublicId: "ACM-ABCDEFGH" } as Parameters<typeof buildStaffActionUrl>[2];
    expect(buildStaffActionUrl("https://api.test/prod", "confirm", session, "secret-for-url-test-0001", 1, acmeClient)).toMatch(
      /^https:\/\/api\.test\/prod\/api\/c\/acme\/staff\/deposit-review\/[^/]+$/
    );
    expect(buildStaffActionUrl("https://api.test/prod", "confirm", session, "secret-for-url-test-0001", 1)).toMatch(
      /^https:\/\/api\.test\/prod\/api\/staff\/deposit-review\/[^/]+$/
    );
    expect(apiBasePath(kalawalaClient)).toBe("/api");
  });
});

describe("enabledClients", () => {
  it("returns registered, non-default clients that are switched on; unknown ids are ignored", () => {
    expect(enabledClients({}, REGISTRY)).toEqual([]);
    expect(enabledClients({ enabledClientIds: ["kalawala", "ghost"] }, REGISTRY)).toEqual([]);
    expect(enabledClients({ enabledClientIds: ["acme"] }, REGISTRY)).toEqual([acmeClient]);
  });
});

describe("request logs and metrics", () => {
  function capture(client?: string): Array<Record<string, unknown>> {
    const entries: Array<Record<string, unknown>> = [];
    const observability = createObservability(
      { serviceName: "booking-api", environment: "test", logLevel: "info", metricsEnabled: true },
      (_level, entry) => entries.push(entry)
    );
    observability.recordHttpRequest({
      correlationId: "c1",
      method: "GET",
      path: "/api/health",
      routePattern: "/api/health",
      statusCode: 200,
      durationMs: 3,
      ...(client ? { client } : {}),
    });
    return entries;
  }

  it("Kalawala's entries carry no client field (same log lines and metric series as before)", () => {
    expect(JSON.stringify(capture())).not.toMatch(/"[Cc]lient"/);
  });

  it("another client's entries carry its id as a field and a metric dimension", () => {
    const text = JSON.stringify(capture("acme"));
    expect(text).toMatch(/"client":"acme"/);
    expect(text).toMatch(/"Client":"acme"/);
  });
});

describe("scheduled jobs", () => {
  function logger(): ObservabilityLogger & { errors: unknown[][] } {
    const errors: unknown[][] = [];
    return { debug: () => {}, info: () => {}, warn: () => {}, error: (...args) => errors.push(args), errors };
  }
  const entries = { acme: new StaticClientSecretEntry(ACME_SECRETS) };

  it("with no client enabled, runs once for Kalawala with the server config", async () => {
    const base = baseConfig();
    const runs: Array<[BookingApiConfig, string | undefined]> = [];
    const result = await runForEachClient({
      base,
      logger: logger(),
      worker: "test",
      clients: REGISTRY,
      run: async (config, clientId) => {
        runs.push([config, clientId]);
        return "kalawala-result";
      },
    });
    expect(result).toBe("kalawala-result");
    expect(runs).toEqual([[base, undefined]]);
  });

  it("runs Kalawala first, then each enabled client with its own config, and returns Kalawala's result", async () => {
    const base = baseConfig(["acme"]);
    const runs: Array<[string | undefined, string | undefined, number | undefined]> = [];
    const result = await runForEachClient({
      base,
      logger: logger(),
      worker: "test",
      clients: REGISTRY,
      clientSecretEntries: entries,
      run: async (config, clientId) => {
        runs.push([clientId, config.client?.id, config.smoobu.customerId]);
        return clientId ?? "kalawala-result";
      },
    });
    expect(result).toBe("kalawala-result");
    expect(runs).toEqual([
      [undefined, undefined, 9],
      ["acme", "acme", 4242],
    ]);
  });

  it("logs a failing client and still returns Kalawala's result", async () => {
    const log = logger();
    const result = await runForEachClient({
      base: baseConfig(["acme"]),
      logger: log,
      worker: "test",
      clients: REGISTRY,
      clientSecretEntries: entries,
      run: async (_config, clientId) => {
        if (clientId) throw new Error("acme smoobu down");
        return "kalawala-result";
      },
    });
    expect(result).toBe("kalawala-result");
    expect(log.errors).toEqual([["test_client_failed", { client: "acme", error: "acme smoobu down" }]]);
  });

  it("still runs other clients when Kalawala's run fails, then rethrows Kalawala's error", async () => {
    const runs: Array<string | undefined> = [];
    await expect(
      runForEachClient({
        base: baseConfig(["acme"]),
        logger: logger(),
        worker: "test",
        clients: REGISTRY,
        clientSecretEntries: entries,
        run: async (_config, clientId) => {
          runs.push(clientId);
          if (!clientId) throw new Error("kalawala failed");
          return "ok";
        },
      })
    ).rejects.toThrow("kalawala failed");
    expect(runs).toEqual([undefined, "acme"]);
  });
});

describe("a client that takes cards through another provider", () => {
  const tiloClient: ClientConfig = {
    ...acmeClient,
    id: "tilo",
    reservationPrefix: "TIL",
    tokens: { portalType: "TIL-portal", signedType: "TIL-signed", signedKeyLabel: "til-signed-token-v1" },
    payments: { provider: "tilopay" },
  };

  function tiloHandler() {
    return createBookingApiHandler(baseConfig(["tilo"]), {
      clients: [...REGISTRY, tiloClient],
      clientSecretEntries: { tilo: new StaticClientSecretEntry(ACME_SECRETS) },
    });
  }

  // POST /holds exists for this client too, as its Tilopay card hold (tilopayRoutes.test.ts).
  const paypalPaths = [
    "/paypal/order",
    "/paypal/capture",
    "/bookings/00000000-0000-4000-8000-000000000001/paypal/create-order",
    "/bookings/00000000-0000-4000-8000-000000000001/paypal/capture",
    "/webhooks/paypal",
  ];
  const writeHeaders = { "idempotency-key": "route-test-idempotency-key-0001" };

  it.each(paypalPaths)("has no PayPal route %s", async (path) => {
    const response = await tiloHandler()(event("POST", `/api/c/tilo${path}`, { body: {}, headers: writeHeaders, origin: ACME_ORIGIN }));
    expect(response.statusCode).toBe(404);
    expect(bodyOf(response)).toMatchObject({ error: { message: "Endpoint not found." } });
  });

  it.each(paypalPaths)("leaves Kalawala's %s in place", async (path) => {
    const response = await tiloHandler()(event("POST", `/api/${path.slice(1)}`, { body: {}, headers: writeHeaders, origin: KALAWALA_ORIGIN }));
    // Reaches the handler: whatever it answers, it isn't "no such endpoint".
    expect(bodyOf(response)).not.toMatchObject({ error: { message: "Endpoint not found." } });
  });
});

describe("payment methods", () => {
  it("tells Kalawala's site that cards go through PayPal while its Tilopay is off", async () => {
    const response = await setup().handler(event("GET", "/api/payment-methods", { origin: KALAWALA_ORIGIN }));
    expect(response.statusCode).toBe(200);
    expect(bodyOf(response)).toEqual({
      paymentMethods: { card: { enabled: true, provider: "paypal", providers: ["paypal"], installments: { enabled: false } }, bankDeposit: { enabled: true } },
    });
  });

  it.each([
    [{ provider: "tilopay" as const }, { enabled: true, provider: "tilopay", providers: ["tilopay"], installments: { enabled: false } }],
    [{ provider: "tilopay" as const, cardEnabled: false }, { enabled: false, provider: null, providers: [], installments: { enabled: false } }],
    [
      { provider: "tilopay" as const, tilopayInstallments: { enabled: true } },
      { enabled: true, provider: "tilopay", providers: ["tilopay"], installments: { enabled: true } },
    ],
    [
      { provider: "paypal" as const, alsoAccept: [{ provider: "tilopay" as const, cardEnabled: false }], tilopayInstallments: { enabled: true } },
      { enabled: true, provider: "paypal", providers: ["paypal"], installments: { enabled: false } },
    ],
    [
      { provider: "paypal" as const, alsoAccept: [{ provider: "tilopay" as const }] },
      { enabled: true, provider: "paypal", providers: ["paypal", "tilopay"], installments: { enabled: false } },
    ],
    [
      { provider: "paypal" as const, cardEnabled: false, alsoAccept: [{ provider: "tilopay" as const }] },
      { enabled: true, provider: "tilopay", providers: ["tilopay"], installments: { enabled: false } },
    ],
  ])("reports cards for a client with %j", async (payments, card) => {
    const tilo: ClientConfig = { ...acmeClient, id: "tilo", reservationPrefix: "TIL", payments };
    const handler = createBookingApiHandler(baseConfig(["tilo"]), {
      clients: [...REGISTRY, tilo],
      clientSecretEntries: { tilo: new StaticClientSecretEntry(ACME_SECRETS) },
    });
    const response = await handler(event("GET", "/api/c/tilo/payment-methods", { origin: ACME_ORIGIN }));
    expect(bodyOf(response)).toEqual({ paymentMethods: { card, bankDeposit: { enabled: true } } });
  });
});

describe("a PayPal client with card payments switched off", () => {
  const depositOnly: ClientConfig = {
    ...acmeClient,
    id: "deponly",
    reservationPrefix: "DEP",
    tokens: { portalType: "DEP-portal", signedType: "DEP-signed", signedKeyLabel: "dep-signed-token-v1" },
    payments: { provider: "paypal", cardEnabled: false },
  };

  function handler() {
    return createBookingApiHandler(baseConfig(["deponly"]), {
      clients: [...REGISTRY, depositOnly],
      clientSecretEntries: { deponly: new StaticClientSecretEntry(ACME_SECRETS) },
    });
  }
  const writeHeaders = { "idempotency-key": "route-test-idempotency-key-0002" };
  const notFound = { error: { message: "Endpoint not found." } };

  it.each(["/holds", "/paypal/order", "/bookings/00000000-0000-4000-8000-000000000001/paypal/create-order"])(
    "can't start a card payment at %s",
    async (path) => {
      const response = await handler()(event("POST", `/api/c/deponly${path}`, { body: {}, headers: writeHeaders, origin: ACME_ORIGIN }));
      expect(response.statusCode).toBe(404);
      expect(bodyOf(response)).toMatchObject(notFound);
    }
  );

  it.each([
    "/paypal/capture",
    "/bookings/00000000-0000-4000-8000-000000000001/paypal/capture",
    "/webhooks/paypal",
    "/deposit-holds",
  ])("still has %s, so payments under way and deposits go through", async (path) => {
    const response = await handler()(event("POST", `/api/c/deponly${path}`, { body: {}, headers: writeHeaders, origin: ACME_ORIGIN }));
    expect(bodyOf(response)).not.toMatchObject(notFound);
  });

  it("tells the site cards are off", async () => {
    const response = await handler()(event("GET", "/api/c/deponly/payment-methods", { origin: ACME_ORIGIN }));
    expect(bodyOf(response)).toMatchObject({ paymentMethods: { card: { enabled: false, provider: null } } });
  });
});
