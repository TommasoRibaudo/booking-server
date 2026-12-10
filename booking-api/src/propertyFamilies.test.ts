/**
 * What guests see for a complex and its units (propertyFamilies.ts): search,
 * calendar, the property list and holds, with Smoobu mocked. The database
 * side, including simultaneous bookings, is propertyFamilies.pg.test.ts.
 */

import { createBookingApiHandler } from "./app";
import { InMemoryBookingSessionRepository } from "./bookingSessions";
import { clearCalendarRatesCache } from "./calendar";
import type { BookingProperty } from "./propertyCatalog";
import { buildCatalog, InMemoryPropertyCatalogRepository } from "./propertyCatalogStore";
import { clearStayRatesCache } from "./search";
import { StaticSecretProvider } from "./secrets";
import { clearSmoobuApartmentCache } from "./smoobuApartments";
import type { BookingApiConfig, LambdaHttpRequest } from "./types";

const home = (id: string, apartment: number, slug: string, parentPropertyId?: string): BookingProperty => ({
  propertyId: id,
  smoobuApartmentId: apartment,
  slug,
  name: slug,
  guestCapacity: 4,
  thumbnailUrl: "https://example.test/x.jpg",
  amenities: [],
  ...(parentPropertyId ? { parentPropertyId } : {}),
});

const COMPLEX = home("00000000-0000-4000-8000-0000000c0000", 770000, "VillasColibri");
const UNIT1 = home("00000000-0000-4000-8000-0000000c0001", 770001, "CasaColibri01", COMPLEX.propertyId);
const UNIT2 = home("00000000-0000-4000-8000-0000000c0002", 770002, "CasaColibri02", COMPLEX.propertyId);
const SOLO = home("00000000-0000-4000-8000-0000000c0009", 770009, "CasaSola");
const HOMES = [COMPLEX, UNIT1, UNIT2, SOLO];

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
    rdsConnectionString: "postgres://u:p@db.example.com:5432/db",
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
afterEach(async () => {
  global.fetch = originalFetch;
  clearStayRatesCache();
  await clearCalendarRatesCache();
});

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

/**
 * Smoobu where `taken` apartments are booked for every date asked about, and
 * `ruledOut` ones refuse for a rule of their own (too many guests).
 */
function mockSmoobu(options: { taken?: number[]; ruledOut?: number[]; listed?: number[] } = {}) {
  const taken = new Set(options.taken ?? []);
  const ruledOut = new Set(options.ruledOut ?? []);
  const listed = options.listed ?? HOMES.map((h) => h.smoobuApartmentId);
  const calls: { path: string; apartments: number[] }[] = [];
  global.fetch = jest.fn(async (url: string | URL, init?: RequestInit) => {
    const parsed = new URL(url.toString());
    if (parsed.pathname === "/api/apartments") {
      return json({ apartments: listed.map((id) => ({ id, name: HOMES.find((h) => h.smoobuApartmentId === id)?.name ?? String(id) })) });
    }
    if (parsed.pathname === "/booking/checkApartmentAvailability") {
      const requested: number[] = JSON.parse(init!.body as string).apartments;
      calls.push({ path: parsed.pathname, apartments: requested });
      const free = requested.filter((id) => !taken.has(id) && !ruledOut.has(id));
      return json({
        availableApartments: free,
        prices: Object.fromEntries(free.map((id) => [String(id), { price: 300, currency: "USD" }])),
        errorMessages: Object.fromEntries([...ruledOut].filter((id) => requested.includes(id)).map((id) => [String(id), { numberOfGuest: 4 }])),
      });
    }
    if (parsed.pathname === "/api/rates") {
      const apartments = parsed.searchParams.getAll("apartments[]").map(Number);
      calls.push({ path: parsed.pathname, apartments });
      const data: Record<string, Record<string, { price: number; available: number; min_length_of_stay: number }>> = {};
      for (const id of apartments) {
        data[String(id)] = {};
        for (let day = 1; day <= 30; day += 1) {
          const date = `2099-06-${String(day).padStart(2, "0")}`;
          // Taken apartments are booked on the 10th-12th only.
          const booked = taken.has(id) && day >= 10 && day <= 12;
          data[String(id)][date] = { price: 300, available: booked ? 0 : 1, min_length_of_stay: 1 };
        }
      }
      return json({ data });
    }
    return json({});
  }) as unknown as typeof fetch;
  return calls;
}

function setup(links: Partial<Record<string, "live" | "missing">> = {}) {
  const repository = new InMemoryPropertyCatalogRepository(HOMES);
  for (const entry of repository.entries) {
    const link = links[entry.property.slug];
    if (link) entry.smoobuLink = link;
  }
  const config: BookingApiConfig = { ...baseConfig, bookingSessions: new InMemoryBookingSessionRepository(), propertyCatalog: repository };
  clearSmoobuApartmentCache(config);
  return { config, repository, handler: createBookingApiHandler(config) };
}

function request(method: string, path: string, body?: unknown, query?: Record<string, string>): LambdaHttpRequest {
  return {
    version: "2.0",
    rawPath: path,
    ...(query ? { queryStringParameters: query } : {}),
    headers: { origin: "https://kalawala.test", "user-agent": "Jest", ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
    requestContext: { http: { method, path, sourceIp: "203.0.113.60", userAgent: "Jest" } },
  };
}

async function searchSlugs(handler: ReturnType<typeof createBookingApiHandler>, guests = 2): Promise<string[]> {
  const response = await handler(
    request("POST", "/api/search", { arrivalDate: "2099-06-10", departureDate: "2099-06-12", guests, language: "en", source: "booking_page" })
  );
  expect(response.statusCode).toBe(200);
  return JSON.parse(response.body).properties.map((p: { slug: string }) => p.slug).sort();
}

describe("search", () => {
  it("offers the whole family when nothing is taken", async () => {
    mockSmoobu();
    expect(await searchSlugs(setup().handler)).toEqual(["CasaColibri01", "CasaColibri02", "CasaSola", "VillasColibri"]);
  });

  it("a taken unit hides the complex, not its sibling", async () => {
    mockSmoobu({ taken: [UNIT1.smoobuApartmentId] });
    expect(await searchSlugs(setup().handler)).toEqual(["CasaColibri02", "CasaSola"]);
  });

  it("a taken complex hides every unit", async () => {
    mockSmoobu({ taken: [COMPLEX.smoobuApartmentId] });
    expect(await searchSlugs(setup().handler)).toEqual(["CasaSola"]);
  });

  it("a unit refused for its own rule (too many guests) doesn't hide the complex", async () => {
    mockSmoobu({ ruledOut: [UNIT1.smoobuApartmentId, UNIT2.smoobuApartmentId] });
    expect(await searchSlugs(setup().handler, 6)).toEqual(["CasaSola", "VillasColibri"]);
  });

  it("a unit deleted in Smoobu takes the complex off sale; the other unit stays", async () => {
    const calls = mockSmoobu({ listed: [COMPLEX, UNIT2, SOLO].map((h) => h.smoobuApartmentId) });
    expect(await searchSlugs(setup().handler)).toEqual(["CasaColibri02", "CasaSola"]);
    expect(calls[0]!.apartments).not.toContain(UNIT1.smoobuApartmentId);
  });

  it("a complex already marked missing stays off sale while its units are bookable", async () => {
    mockSmoobu({ listed: [UNIT1, UNIT2, SOLO].map((h) => h.smoobuApartmentId) });
    expect(await searchSlugs(setup({ VillasColibri: "missing" }).handler)).toEqual(["CasaColibri01", "CasaColibri02", "CasaSola"]);
  });
});

describe("calendar", () => {
  async function unavailableDays(handler: ReturnType<typeof createBookingApiHandler>, slug: string): Promise<string[]> {
    const response = await handler(request("GET", `/api/calendar/${slug}`, undefined, { month: "2099-06", language: "en" }));
    expect(response.statusCode).toBe(200);
    return JSON.parse(response.body)
      .days.filter((day: { available: boolean }) => !day.available)
      .map((day: { date: string }) => day.date);
  }

  it("a unit's nights close when its complex is booked, and the complex's when any unit is", async () => {
    mockSmoobu({ taken: [UNIT1.smoobuApartmentId] });
    const { handler } = setup();
    const booked = ["2099-06-10", "2099-06-11", "2099-06-12"];
    expect(await unavailableDays(handler, "VillasColibri")).toEqual(booked);
    expect(await unavailableDays(handler, "CasaColibri01")).toEqual(booked);
    expect(await unavailableDays(handler, "CasaColibri02")).toEqual([]);
  });

  it("asks Smoobu about the relatives in the same call, and only for family members", async () => {
    const calls = mockSmoobu({ taken: [COMPLEX.smoobuApartmentId] });
    const { handler } = setup();
    expect(await unavailableDays(handler, "CasaColibri02")).toEqual(["2099-06-10", "2099-06-11", "2099-06-12"]);
    await unavailableDays(handler, "CasaSola");
    const rateCalls = calls.filter((call) => call.path === "/api/rates").map((call) => call.apartments);
    expect(rateCalls).toEqual([[UNIT2.smoobuApartmentId, COMPLEX.smoobuApartmentId], [SOLO.smoobuApartmentId]]);
  });
});

describe("property list", () => {
  it("names each unit's complex and each complex's units", async () => {
    mockSmoobu();
    const response = await setup().handler(request("GET", "/api/properties"));
    const bySlug = Object.fromEntries(
      JSON.parse(response.body).properties.map((p: { slug: string }) => [p.slug, p])
    );
    expect(bySlug.VillasColibri).toMatchObject({ parentSlug: null, unitSlugs: ["CasaColibri01", "CasaColibri02"], bookable: true });
    expect(bySlug.CasaColibri01).toMatchObject({ parentSlug: "VillasColibri", unitSlugs: [] });
    expect(bySlug.CasaSola).toMatchObject({ parentSlug: null, unitSlugs: [] });
  });

  it("shows the complex as not bookable while a unit is missing", async () => {
    mockSmoobu({ listed: [COMPLEX, UNIT2, SOLO].map((h) => h.smoobuApartmentId) });
    const response = await setup({ CasaColibri01: "missing" }).handler(request("GET", "/api/properties"));
    const bookable = Object.fromEntries(
      JSON.parse(response.body).properties.map((p: { slug: string; bookable: boolean }) => [p.slug, p.bookable])
    );
    expect(bookable).toEqual({ VillasColibri: false, CasaColibri01: false, CasaColibri02: true, CasaSola: true });
  });
});

describe("catalog", () => {
  it("isBookable refuses a complex with a missing unit", () => {
    const catalog = buildCatalog(
      HOMES.map((property) => ({ property, smoobuLink: property === UNIT2 ? ("missing" as const) : ("live" as const), smoobuName: property.name }))
    );
    expect(catalog.isBookable(COMPLEX.propertyId)).toBe(false);
    expect(catalog.isBookable(UNIT1.propertyId)).toBe(true);
    expect(catalog.isBookable(UNIT2.propertyId)).toBe(false);
  });
});
