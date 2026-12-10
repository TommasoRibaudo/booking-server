import { createBookingApiHandler } from "./app";
import { InMemoryBookingSessionRepository } from "./bookingSessions";
import { kalawalaClient } from "./clients/kalawala";
import { kalawalaProperties } from "./clients/kalawala/properties";
import type { BookingProperty } from "./propertyCatalog";
import {
  CATALOG_TTL_MS,
  CatalogEntry,
  catalogFor,
  InMemoryPropertyCatalogRepository,
  PropertyCatalogRepository,
  refreshPropertyCatalog,
} from "./propertyCatalogStore";
import { clearStayRatesCache } from "./search";
import { StaticSecretProvider } from "./secrets";
import type { BookingApiConfig, LambdaHttpRequest, ObservabilityLogger } from "./types";

const geco = kalawalaProperties.find((property) => property.slug === "Geco")!;
const rana = kalawalaProperties.find((property) => property.slug === "Rana")!;

/** Reads return `result` (every home live); writes behave like the in-memory repository. */
class StubCatalogRepository extends InMemoryPropertyCatalogRepository {
  calls = 0;
  constructor(public result: BookingProperty[] | Error) {
    super(result instanceof Error ? [] : result);
  }

  override async listEntries(): Promise<CatalogEntry[]> {
    this.calls += 1;
    if (this.result instanceof Error) {
      throw this.result;
    }
    return this.result.map((property) => ({ property, smoobuLink: "live", smoobuName: property.name }));
  }
}

function silentLogger(): ObservabilityLogger & { warn: jest.Mock } {
  return { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
}

describe("catalogFor", () => {
  it("uses the client's built-in list when there is no database", () => {
    const catalog = catalogFor({ client: kalawalaClient });
    expect(catalog.properties).toBe(kalawalaProperties);
    expect(catalog.propertiesById.get(geco.propertyId)).toBe(geco);
    expect(catalog.propertiesBySmoobuId.get(geco.smoobuApartmentId)).toBe(geco);
  });

  it("treats a config without a client as Kalawala", () => {
    expect(catalogFor({}).properties).toBe(kalawalaProperties);
  });

  it("uses the built-in list until the database catalog has been loaded", () => {
    const repository = new StubCatalogRepository([geco]);
    expect(catalogFor({ propertyCatalog: repository }).properties).toBe(kalawalaProperties);
  });
});

describe("refreshPropertyCatalog", () => {
  it("loads the database catalog and indexes it", async () => {
    const config = { propertyCatalog: new StubCatalogRepository([geco, rana]) };
    await refreshPropertyCatalog(config);

    const catalog = catalogFor(config);
    expect(catalog.properties).toEqual([geco, rana]);
    expect(catalog.propertiesById.get(rana.propertyId)).toEqual(rana);
    expect(catalog.propertiesBySmoobuId.get(geco.smoobuApartmentId)).toEqual(geco);
    expect(catalog.propertiesById.has(kalawalaProperties[4]!.propertyId)).toBe(false);
  });

  it("reloads only after the TTL", async () => {
    const repository = new StubCatalogRepository([geco]);
    const config = { propertyCatalog: repository };

    await refreshPropertyCatalog(config, undefined, 1_000);
    await refreshPropertyCatalog(config, undefined, 1_000 + CATALOG_TTL_MS - 1);
    expect(repository.calls).toBe(1);

    repository.result = [geco, rana];
    await refreshPropertyCatalog(config, undefined, 1_000 + CATALOG_TTL_MS);
    expect(repository.calls).toBe(2);
    expect(catalogFor(config).properties).toEqual([geco, rana]);
  });

  it("shares one load between concurrent requests", async () => {
    const repository = new StubCatalogRepository([geco]);
    const config = { propertyCatalog: repository };
    await Promise.all([refreshPropertyCatalog(config), refreshPropertyCatalog(config), refreshPropertyCatalog(config)]);
    expect(repository.calls).toBe(1);
  });

  it("keeps the last loaded catalog when a reload fails", async () => {
    const repository = new StubCatalogRepository([geco]);
    const config = { propertyCatalog: repository };
    const logger = silentLogger();

    await refreshPropertyCatalog(config, logger, 1_000);
    repository.result = new Error("connection reset");
    await refreshPropertyCatalog(config, logger, 1_000 + CATALOG_TTL_MS);

    expect(catalogFor(config).properties).toEqual([geco]);
    expect(logger.warn).toHaveBeenCalledWith(
      "property_catalog_load_failed",
      expect.objectContaining({ client: "kalawala", fallback: "last_loaded", error: "connection reset" })
    );
  });

  it("falls back to the built-in list when the first load fails, and retries after the TTL", async () => {
    const repository = new StubCatalogRepository(new Error("database down"));
    const config = { propertyCatalog: repository };
    const logger = silentLogger();

    await refreshPropertyCatalog(config, logger, 1_000);
    expect(catalogFor(config).properties).toBe(kalawalaProperties);
    expect(logger.warn).toHaveBeenCalledWith(
      "property_catalog_load_failed",
      expect.objectContaining({ fallback: "built_in" })
    );

    // No retry on every request while the database is failing.
    await refreshPropertyCatalog(config, logger, 1_500);
    expect(repository.calls).toBe(1);

    repository.result = [geco];
    await refreshPropertyCatalog(config, logger, 1_000 + CATALOG_TTL_MS);
    expect(catalogFor(config).properties).toEqual([geco]);
  });

  it("never takes every home away: an empty result counts as a failed read", async () => {
    const config = { propertyCatalog: new StubCatalogRepository([]) };
    const logger = silentLogger();
    await refreshPropertyCatalog(config, logger);
    expect(catalogFor(config).properties).toBe(kalawalaProperties);
    expect(logger.warn).toHaveBeenCalledWith("property_catalog_load_failed", expect.anything());
  });

  it("does nothing without a database", async () => {
    await expect(refreshPropertyCatalog({ client: kalawalaClient })).resolves.toBeUndefined();
  });
});

describe("the HTTP handler reads the database catalog", () => {
  const baseConfig: BookingApiConfig = {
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
      portalSessionSecret: "portal-session-secret-value",
      rdsConnectionString: "postgres://booking_user:booking_password@db.example.com:5432/kalawala_booking",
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
    paypal: {
      baseUrl: "https://api-m.sandbox.paypal.com",
      timeoutMs: 10_000,
      orderReturnUrl: "",
      orderCancelUrl: "",
    },
    hold: { defaultTtlMinutes: 60, idempotencyTtlMinutes: 1440, staleIdempotencyLockSeconds: 120 },
    abuseProtection: { enabled: false, captchaChallengesEnabled: false, maxTrackedBuckets: 100 },
    email: { fromAddress: "test@kalawala.com", region: "us-east-1", disabled: true },
    observability: { serviceName: "booking-api", environment: "test", logLevel: "silent", metricsEnabled: false },
  };

  const originalFetch = global.fetch;
  afterEach(() => {
    global.fetch = originalFetch;
    clearStayRatesCache();
  });

  function searchEvent(): LambdaHttpRequest {
    const body = { arrivalDate: "2099-06-10", departureDate: "2099-06-12", guests: 2, language: "en", source: "booking_page" };
    return {
      version: "2.0",
      rawPath: "/api/search",
      headers: { "content-type": "application/json", origin: "https://kalawala.test", "user-agent": "Jest" },
      body: JSON.stringify(body),
      requestContext: { http: { method: "POST", path: "/api/search", sourceIp: "203.0.113.20", userAgent: "Jest" } },
    };
  }

  async function apartmentsSentToSmoobu(propertyCatalog: PropertyCatalogRepository): Promise<number[]> {
    const fetchFn = jest.fn(async () =>
      new Response(JSON.stringify({ availableApartments: [], prices: {}, errorMessages: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    );
    global.fetch = fetchFn as unknown as typeof fetch;
    const handler = createBookingApiHandler({
      ...baseConfig,
      bookingSessions: new InMemoryBookingSessionRepository(),
      propertyCatalog,
    });

    const response = await handler(searchEvent());
    expect(response.statusCode).toBe(200);
    const availabilityCall = (fetchFn.mock.calls as unknown as [URL | string, RequestInit][]).find(([url]) =>
      url.toString().includes("/booking/checkApartmentAvailability")
    );
    return JSON.parse(availabilityCall![1].body as string).apartments;
  }

  it("searches the homes in the database", async () => {
    const apartments = await apartmentsSentToSmoobu(new StubCatalogRepository([rana, geco]));
    expect(apartments).toEqual([rana.smoobuApartmentId, geco.smoobuApartmentId]);
  });

  it("searches the built-in list when the database read fails", async () => {
    const apartments = await apartmentsSentToSmoobu(new StubCatalogRepository(new Error("database down")));
    expect(apartments).toEqual(kalawalaProperties.map((property) => property.smoobuApartmentId));
  });
});
