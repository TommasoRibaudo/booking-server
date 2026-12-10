import { createBookingApiHandler } from "./app";
import { InMemoryBookingSessionRepository } from "./bookingSessions";
import { kalawalaProperties } from "./clients/kalawala/properties";
import type { HoldRecord, HoldRepository } from "./holds";
import type { BookingProperty } from "./propertyCatalog";
import { CatalogEntry, catalogFor, InMemoryPropertyCatalogRepository } from "./propertyCatalogStore";
import { normalizeSmoobuName, planCatalogSync, syncPropertyCatalog } from "./propertySync";
import { buildApartmentList, clearSmoobuApartmentCache, SmoobuApartment } from "./smoobuApartments";
import { clearStayRatesCache } from "./search";
import { StaticSecretProvider } from "./secrets";
import type { BookingApiConfig, LambdaHttpRequest, ObservabilityLogger } from "./types";

const byslug = (slug: string) => kalawalaProperties.find((property) => property.slug === slug)!;
const geco = byslug("Geco");
const rana = byslug("Rana");
const areka = byslug("Areka");
const lirio = byslug("Lirio");

function entry(property: BookingProperty, smoobuLink: "live" | "missing" = "live", smoobuName = property.name): CatalogEntry {
  return { property, smoobuLink, smoobuName };
}

function apartmentsOf(...items: [number, string][]): SmoobuApartment[] {
  return items.map(([id, name]) => ({ id, name }));
}

describe("normalizeSmoobuName", () => {
  it("ignores case and spacing, which staff type inconsistently", () => {
    expect(normalizeSmoobuName("[NMT]Areka")).toBe(normalizeSmoobuName("[nmt] Areka"));
    expect(normalizeSmoobuName("[PRL] Casa  2  Ginger")).toBe(normalizeSmoobuName("[PRL] Casa 2 Ginger"));
    expect(normalizeSmoobuName(null)).toBe("");
  });
});

describe("planCatalogSync", () => {
  const entries = [entry(geco, "live", "Geco"), entry(rana, "live", "Rana"), entry(areka, "live", "[NMT]Areka")];
  const allThree = apartmentsOf([geco.smoobuApartmentId, "Geco"], [rana.smoobuApartmentId, "Rana"], [areka.smoobuApartmentId, "[NMT]Areka"]);

  it("changes nothing when Smoobu matches the catalog", () => {
    const plan = planCatalogSync(entries, buildApartmentList(allThree));
    expect(plan).toMatchObject({ missing: [], restored: [], relinked: [], unmapped: [] });
    expect(plan.seen).toHaveLength(3);
  });

  it("marks a home missing when its listing is deleted in Smoobu", () => {
    const plan = planCatalogSync(entries, buildApartmentList(allThree.filter((a) => a.id !== rana.smoobuApartmentId)));
    expect(plan.missing.map((e) => e.property.slug)).toEqual(["Rana"]);
  });

  it("re-links a listing re-added under the same name, even with different spacing", () => {
    const withRanaMissing = [entries[0]!, entry(rana, "missing", "Rana"), entry(areka, "missing", "[NMT]Areka")];
    const list = buildApartmentList([...allThree.slice(0, 1), { id: 9_000_001, name: "[NMT] Areka" }]);
    const plan = planCatalogSync(withRanaMissing, list);
    expect(plan.relinked.map((r) => [r.entry.property.slug, r.apartment.id])).toEqual([["Areka", 9_000_001]]);
    expect(plan.unmapped).toEqual([]);
    expect(plan.missing).toEqual([]);
  });

  it("re-links a listing deleted and re-added between two syncs, without reporting it removed", () => {
    const list = buildApartmentList([...allThree.filter((a) => a.id !== rana.smoobuApartmentId), { id: 9_000_002, name: "Rana" }]);
    const plan = planCatalogSync(entries, list);
    expect(plan.relinked.map((r) => r.entry.property.slug)).toEqual(["Rana"]);
    expect(plan.missing).toEqual([]);
  });

  it("restores a missing home whose old apartment id is back", () => {
    const plan = planCatalogSync([entries[0]!, entry(rana, "missing"), entries[2]!], buildApartmentList(allThree));
    expect(plan.restored.map((e) => e.property.slug)).toEqual(["Rana"]);
  });

  it("keeps a renamed re-add offline: no name match", () => {
    const plan = planCatalogSync(
      [entries[0]!, entry(rana, "missing", "Rana"), entries[2]!],
      buildApartmentList([...allThree.filter((a) => a.id !== rana.smoobuApartmentId), { id: 9_000_003, name: "Casa Rana 2" }])
    );
    expect(plan.relinked).toEqual([]);
    expect(plan.unmapped.map((a) => a.id)).toEqual([9_000_003]);
  });

  it("never guesses when two missing homes share the name", () => {
    const twins = [entries[0]!, entry(rana, "missing", "Casa 1"), entry(areka, "missing", "Casa 1")];
    const plan = planCatalogSync(twins, buildApartmentList([allThree[0]!, { id: 9_000_004, name: "Casa 1" }]));
    expect(plan.relinked).toEqual([]);
    expect(plan.unmapped.map((a) => a.id)).toEqual([9_000_004]);
  });

  it("never guesses when two new listings share a missing home's name", () => {
    const plan = planCatalogSync(
      [entries[0]!, entry(rana, "missing", "Rana")],
      buildApartmentList([allThree[0]!, { id: 9_000_005, name: "Rana" }, { id: 9_000_006, name: "rana" }])
    );
    expect(plan.relinked).toEqual([]);
    expect(plan.unmapped.map((a) => a.id).sort()).toEqual([9_000_005, 9_000_006]);
  });

  it("records a brand-new listing as unmapped, never publishes it", () => {
    const plan = planCatalogSync(entries, buildApartmentList([...allThree, { id: 9_000_007, name: "Casa Nueva" }]));
    expect(plan.unmapped.map((a) => a.id)).toEqual([9_000_007]);
    expect(plan.relinked).toEqual([]);
  });

  it("does nothing when Smoobu returns no apartments", () => {
    expect(planCatalogSync(entries, buildApartmentList([])).skip).toBe("empty_list");
  });

  it("does nothing when Smoobu's list contains none of the live homes (wrong account, API trouble)", () => {
    const plan = planCatalogSync(entries, buildApartmentList(apartmentsOf([1, "Someone else's flat"])));
    expect(plan.skip).toBe("no_live_home_in_list");
    expect(plan.missing).toEqual([]);
  });

  it("still lets a client delete most of its homes", () => {
    const plan = planCatalogSync(entries, buildApartmentList(allThree.slice(0, 1)));
    expect(plan.skip).toBeUndefined();
    expect(plan.missing.map((e) => e.property.slug)).toEqual(["Rana", "Areka"]);
  });
});

// ─── sync against a repository, with Smoobu mocked ─────────────────────────────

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
  paypal: { baseUrl: "https://api-m.sandbox.paypal.com", timeoutMs: 10_000, orderReturnUrl: "", orderCancelUrl: "" },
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

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** Smoobu with a mutable apartment list; availability says every requested apartment is free. */
function mockSmoobu(initial: SmoobuApartment[]) {
  const state = { apartments: initial, availabilityCalls: [] as number[][] };
  const fetchFn = jest.fn(async (url: string | URL, init?: RequestInit) => {
    const pathname = new URL(url.toString()).pathname;
    if (pathname === "/api/apartments") {
      return json({ apartments: state.apartments });
    }
    if (pathname === "/booking/checkApartmentAvailability") {
      const requested: number[] = JSON.parse(init!.body as string).apartments;
      state.availabilityCalls.push(requested);
      return json({
        availableApartments: requested,
        prices: Object.fromEntries(requested.map((id) => [String(id), { price: 300, currency: "USD" }])),
        errorMessages: {},
      });
    }
    return json({ data: {} });
  });
  global.fetch = fetchFn as unknown as typeof fetch;
  return state;
}

function recordingLogger() {
  const events: { level: string; event: string; fields?: Record<string, unknown> }[] = [];
  const log = (level: string) => (event: string, fields?: Record<string, unknown>) => events.push({ level, event, fields });
  const logger: ObservabilityLogger = { debug: log("debug"), info: log("info"), warn: log("warn"), error: log("error") };
  return { logger, events, named: (name: string) => events.filter((e) => e.event === name) };
}

const smoobuNames = { [areka.smoobuApartmentId]: "[NMT]Areka", [lirio.smoobuApartmentId]: "[NMT] Lirio" };
const liveApartments = () =>
  kalawalaProperties.map((property) => ({ id: property.smoobuApartmentId, name: smoobuNames[property.smoobuApartmentId] ?? property.name }));

describe("syncPropertyCatalog", () => {
  let config: BookingApiConfig;
  let repository: InMemoryPropertyCatalogRepository;

  beforeEach(() => {
    repository = new InMemoryPropertyCatalogRepository(kalawalaProperties, smoobuNames);
    config = { ...baseConfig, propertyCatalog: repository };
  });

  it("does nothing without a database", async () => {
    await expect(syncPropertyCatalog(baseConfig)).resolves.toEqual({ status: "no_database" });
  });

  it("takes a deleted listing off the catalog and alerts once", async () => {
    const smoobu = mockSmoobu(liveApartments().filter((a) => a.id !== rana.smoobuApartmentId));
    const { logger, named } = recordingLogger();

    expect(await syncPropertyCatalog(config, { logger })).toEqual({ status: "synced", changed: true });
    expect(catalogFor(config).isBookable(rana.propertyId)).toBe(false);
    expect(catalogFor(config).bookable).toHaveLength(kalawalaProperties.length - 1);
    // Still in the catalog: its bookings, portal and emails keep working.
    expect(catalogFor(config).propertiesById.get(rana.propertyId)?.slug).toBe("Rana");
    expect(named("property_sync_listing_removed")).toHaveLength(1);
    expect(named("property_sync_listing_removed")[0]!.fields).toMatchObject({ slug: "Rana", upcomingWebsiteStays: "unknown" });

    // The same list again: no database work, no second alert.
    expect(await syncPropertyCatalog(config, { logger, nowMs: Date.now() + 61_000 })).toEqual({ status: "unchanged" });
    expect(await syncPropertyCatalog(config, { logger, force: true })).toEqual({ status: "synced", changed: false });
    expect(named("property_sync_listing_removed")).toHaveLength(1);
    expect(smoobu.availabilityCalls).toEqual([]);
  });

  it("names the website guests still booked on a deleted home", async () => {
    mockSmoobu(liveApartments().filter((a) => a.id !== rana.smoobuApartmentId));
    const stay = {
      propertyId: rana.propertyId,
      bookingSessionId: "session-1",
      arrivalDate: "2099-01-10",
      departureDate: "2099-01-12",
      smoobuReservationId: 555,
    } as HoldRecord;
    const other = { ...stay, propertyId: geco.propertyId, bookingSessionId: "session-2" } as HoldRecord;
    const holds = { listConfirmedFutureStays: jest.fn(async () => [stay, other]) } as unknown as HoldRepository;
    const { logger, named } = recordingLogger();

    await syncPropertyCatalog({ ...config, holds }, { logger });

    const [alert] = named("property_sync_removed_with_bookings");
    expect(alert?.level).toBe("error");
    expect(alert?.fields).toMatchObject({ slug: "Rana", upcomingWebsiteStays: 1 });
    expect(alert?.fields?.stays).toEqual([
      { bookingSessionId: "session-1", arrivalDate: "2099-01-10", departureDate: "2099-01-12", smoobuReservationId: 555 },
    ]);
  });

  it("brings a re-added listing back to the same home under its new id", async () => {
    const smoobu = mockSmoobu(liveApartments().filter((a) => a.id !== areka.smoobuApartmentId));
    const { logger, named } = recordingLogger();
    await syncPropertyCatalog(config, { logger });
    expect(catalogFor(config).isBookable(areka.propertyId)).toBe(false);

    smoobu.apartments = [...smoobu.apartments, { id: 7_777_777, name: "[NMT] Areka" }];
    await syncPropertyCatalog(config, { logger, force: true });

    const catalog = catalogFor(config);
    expect(catalog.isBookable(areka.propertyId)).toBe(true);
    expect(catalog.propertiesById.get(areka.propertyId)).toMatchObject({ slug: "Areka", smoobuApartmentId: 7_777_777 });
    expect(named("property_sync_listing_relinked")[0]?.fields).toMatchObject({
      slug: "Areka",
      previousSmoobuApartmentId: areka.smoobuApartmentId,
      smoobuApartmentId: 7_777_777,
    });
  });

  it("records an unknown listing once and forgets it when it goes away", async () => {
    const smoobu = mockSmoobu([...liveApartments(), { id: 8_888_888, name: "Casa Nueva" }]);
    const { logger, named } = recordingLogger();

    await syncPropertyCatalog(config, { logger });
    await syncPropertyCatalog(config, { logger, force: true });
    expect(named("property_sync_unmapped_apartment")).toHaveLength(1);
    expect(repository.unmapped.has(8_888_888)).toBe(true);
    expect(catalogFor(config).propertiesBySmoobuId.has(8_888_888)).toBe(false);

    smoobu.apartments = liveApartments();
    await syncPropertyCatalog(config, { logger, force: true });
    expect(repository.unmapped.size).toBe(0);
  });

  it("changes nothing and alerts when the list holds none of the client's homes", async () => {
    mockSmoobu([{ id: 1, name: "Someone else's flat" }]);
    const { logger, named } = recordingLogger();

    expect(await syncPropertyCatalog(config, { logger })).toEqual({ status: "skipped", reason: "no_live_home_in_list" });
    expect(catalogFor(config).bookable).toHaveLength(kalawalaProperties.length);
    expect(named("property_sync_skipped")[0]?.level).toBe("error");
  });

  it("changes nothing when Smoobu can't be reached", async () => {
    global.fetch = jest.fn(async () => json({ error: "down" }, 503)) as unknown as typeof fetch;
    const { logger } = recordingLogger();
    expect(await syncPropertyCatalog(config, { logger })).toEqual({ status: "list_unavailable" });
    expect(repository.entries.every((e) => e.smoobuLink === "live")).toBe(true);
  });
});

// ─── search follows Smoobu ─────────────────────────────────────────────────────

describe("search follows the listings in Smoobu", () => {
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

  function setup() {
    const repository = new InMemoryPropertyCatalogRepository(kalawalaProperties, smoobuNames);
    const config = { ...baseConfig, bookingSessions: new InMemoryBookingSessionRepository(), propertyCatalog: repository };
    clearSmoobuApartmentCache(config);
    return { repository, handler: createBookingApiHandler(config) };
  }

  it("never sends Smoobu a listing it no longer has, and drops the home from results", async () => {
    const smoobu = mockSmoobu(liveApartments().filter((a) => a.id !== geco.smoobuApartmentId));
    const { repository, handler } = setup();

    const response = await handler(searchEvent());

    expect(response.statusCode).toBe(200);
    expect(smoobu.availabilityCalls[0]).not.toContain(geco.smoobuApartmentId);
    expect(smoobu.availabilityCalls[0]).toHaveLength(kalawalaProperties.length - 1);
    const slugs = JSON.parse(response.body).properties.map((p: { slug: string }) => p.slug);
    expect(slugs).not.toContain("Geco");
    expect(repository.entries.find((e) => e.property.slug === "Geco")?.smoobuLink).toBe("missing");
  });

  it("searches a re-added listing under its new id, as the same home", async () => {
    const smoobu = mockSmoobu([
      ...liveApartments().filter((a) => a.id !== rana.smoobuApartmentId),
      { id: 6_666_666, name: "Casa Rana" },
    ]);
    const { handler } = setup();

    const response = await handler(searchEvent());

    expect(smoobu.availabilityCalls[0]).toContain(6_666_666);
    expect(smoobu.availabilityCalls[0]).not.toContain(rana.smoobuApartmentId);
    const rana2 = JSON.parse(response.body).properties.find((p: { slug: string }) => p.slug === "Rana");
    expect(rana2?.propertyId).toBe(rana.propertyId);
  });

  it("answers 'no availability' without calling Smoobu when every listing has been deleted", async () => {
    // Every home already missing; Smoobu holds only a listing we don't know.
    const smoobu = mockSmoobu([{ id: 5_555_555, name: "Casa Nueva" }]);
    const { repository, handler } = setup();
    for (const e of repository.entries) {
      e.smoobuLink = "missing";
    }

    const response = await handler(searchEvent());

    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body).properties).toEqual([]);
    expect(smoobu.availabilityCalls).toEqual([]);
  });
});

describe("the calendar follows the listings in Smoobu", () => {
  function calendarEvent(slug: string): LambdaHttpRequest {
    return {
      version: "2.0",
      rawPath: `/api/calendar/${slug}`,
      queryStringParameters: { month: "2099-06", language: "en" },
      headers: { origin: "https://kalawala.test", "user-agent": "Jest" },
      requestContext: { http: { method: "GET", path: `/api/calendar/${slug}`, sourceIp: "203.0.113.30", userAgent: "Jest" } },
    };
  }

  it("answers 404 property_not_bookable for a home deleted in Smoobu, without asking Smoobu for its rates", async () => {
    const fetchFn = jest.fn(async (url: string | URL) => {
      const pathname = new URL(url.toString()).pathname;
      if (pathname === "/api/apartments") {
        return json({ apartments: liveApartments().filter((a) => a.id !== rana.smoobuApartmentId) });
      }
      return json({ data: {} });
    });
    global.fetch = fetchFn as unknown as typeof fetch;
    const config = { ...baseConfig, propertyCatalog: new InMemoryPropertyCatalogRepository(kalawalaProperties, smoobuNames) };
    const handler = createBookingApiHandler(config);

    const response = await handler(calendarEvent("Rana"));

    expect(response.statusCode).toBe(404);
    expect(JSON.parse(response.body).error.code).toBe("property_not_bookable");
    const calledPaths = fetchFn.mock.calls.map(([url]) => new URL(url.toString()).pathname);
    expect(calledPaths).not.toContain("/api/rates");
  });
});

describe("GET /api/properties follows the listings in Smoobu", () => {
  function listEvent(): LambdaHttpRequest {
    return {
      version: "2.0",
      rawPath: "/api/properties",
      headers: { origin: "https://kalawala.test", "user-agent": "Jest" },
      requestContext: { http: { method: "GET", path: "/api/properties", sourceIp: "203.0.113.40", userAgent: "Jest" } },
    };
  }

  type Listed = { slug: string; bookable: boolean; propertyId: string; petFriendly: boolean };

  it("lists every built-in home as bookable without asking Smoobu when there is no database", async () => {
    const fetchFn = jest.fn();
    global.fetch = fetchFn as unknown as typeof fetch;
    const response = await createBookingApiHandler(baseConfig)(listEvent());

    expect(response.statusCode).toBe(200);
    expect(response.headers?.["Cache-Control"]).toBe("public, max-age=60");
    expect(response.headers?.["Access-Control-Allow-Origin"]).toBe("https://kalawala.test");
    const properties: Listed[] = JSON.parse(response.body).properties;
    expect(properties.map((p) => p.slug)).toEqual(kalawalaProperties.map((p) => p.slug));
    expect(properties.every((p) => p.bookable)).toBe(true);
    expect(properties.find((p) => p.slug === "Geco")).toMatchObject({
      name: "Casa Geco",
      guestCapacity: 5,
      petFriendly: true,
      parentSlug: null,
      unitSlugs: [],
    });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("keeps a deleted home in the list, not bookable, and makes it bookable again when re-added", async () => {
    const smoobu = mockSmoobu(liveApartments().filter((a) => a.id !== rana.smoobuApartmentId));
    const config = { ...baseConfig, propertyCatalog: new InMemoryPropertyCatalogRepository(kalawalaProperties, smoobuNames) };
    clearSmoobuApartmentCache(config);
    const handler = createBookingApiHandler(config);

    let properties: Listed[] = JSON.parse((await handler(listEvent())).body).properties;
    expect(properties).toHaveLength(kalawalaProperties.length);
    expect(properties.find((p) => p.slug === "Rana")?.bookable).toBe(false);
    expect(properties.filter((p) => p.bookable)).toHaveLength(kalawalaProperties.length - 1);

    // Re-added in Smoobu; a minute later the cached list expires.
    smoobu.apartments = [...smoobu.apartments, { id: 4_444_444, name: "Casa Rana" }];
    const later = Date.now() + 61_000;
    const clock = jest.spyOn(Date, "now").mockReturnValue(later);
    properties = JSON.parse((await handler(listEvent())).body).properties;
    expect(properties.find((p) => p.slug === "Rana")).toMatchObject({ bookable: true, propertyId: rana.propertyId });
    clock.mockRestore();
  });

  it("shows a home as not bookable the moment Smoobu stops listing it, before the sync has written", async () => {
    mockSmoobu(liveApartments().filter((a) => a.id !== geco.smoobuApartmentId));
    // A catalog that never changes: the database write is what is "late".
    const repository = new InMemoryPropertyCatalogRepository(kalawalaProperties, smoobuNames);
    repository.markMissing = async () => false;
    const config = { ...baseConfig, propertyCatalog: repository };
    clearSmoobuApartmentCache(config);

    const properties: Listed[] = JSON.parse((await createBookingApiHandler(config)(listEvent())).body).properties;
    expect(properties.find((p) => p.slug === "Geco")?.bookable).toBe(false);
  });
});
