/**
 * The client registry, and proof that a second client's settings actually
 * reach the output. If a handler still hard-coded a Kalawala value, the
 * "other client" tests below would see Kalawala's value instead of Acme's.
 */

import { createBookingApiHandler } from "../app";
import { InMemoryBookingSessionRepository } from "../bookingSessions";
import { cancellationDeadlineIso, evaluateCancellationEligibility } from "../cancellationPolicy";
import { renderBookingConfirmedEmail } from "../emailTemplates";
import type { BookingProperty } from "../propertyCatalog";
import { MissingSecretProvider } from "../secrets";
import type { BookingApiConfig, LambdaHttpRequest } from "../types";
import { clientFor, defaultClient, DEFAULT_CLIENT_ID, getClient } from "./index";
import { kalawalaClient } from "./kalawala";
import type { ClientConfig } from "./types";

const acmeProperty: BookingProperty = {
  propertyId: "00000000-0000-4000-8000-00000000a001",
  smoobuApartmentId: 990001,
  slug: "casa-acme",
  name: "Casa Acme",
  guestCapacity: 4,
  thumbnailUrl: "https://example.test/acme.jpg",
  amenities: [{ code: "wifi", label: "WiFi" }],
};

/** A made-up second business. Copy is Kalawala's; everything else differs. */
const acmeClient: ClientConfig = {
  ...kalawalaClient,
  id: "acme",
  name: "Acme Stays",
  brand: { name: "Acme Stays", primaryColor: "#111111", accentColor: "#222222", emailFontFamily: "Georgia,serif" },
  properties: [acmeProperty],
  propertiesById: new Map([[acmeProperty.propertyId, acmeProperty]]),
  propertiesBySmoobuId: new Map([[acmeProperty.smoobuApartmentId, acmeProperty]]),
  links: {
    bookPath: (language) => `/${language}/reservar`,
    listingPath: (slug, language) => `/${language}/casas/${slug}`,
  },
  deposit: {
    contactMethods: [{ type: "email", label: "hola@acme.test", url: "mailto:hola@acme.test" }],
    bankInfoFor: () => ({
      sinpePhone: "0000 0000",
      sinpeName: "Acme SA",
      bankAccount: { accountHolder: "Acme SA", colonesIban: "CR00ACMECRC", dolaresIban: "CR00ACMEUSD" },
    }),
  },
  cancellation: { checkInHourLocal: 14, utcOffsetHours: 6, cutoffHours: 72 },
};

describe("client registry", () => {
  it("resolves Kalawala by id and as the default", () => {
    expect(DEFAULT_CLIENT_ID).toBe("kalawala");
    expect(getClient("kalawala")).toBe(kalawalaClient);
    expect(defaultClient).toBe(kalawalaClient);
  });

  it("returns nothing for an unknown client", () => {
    expect(getClient("nobody")).toBeUndefined();
    expect(getClient("")).toBeUndefined();
  });

  it("treats a config without a client as Kalawala", () => {
    expect(clientFor({})).toBe(kalawalaClient);
    expect(clientFor({ client: acmeClient })).toBe(acmeClient);
  });

  it("indexes every Kalawala property by id and Smoobu apartment, with no duplicates", () => {
    const { properties, propertiesById, propertiesBySmoobuId } = kalawalaClient;
    expect(propertiesById.size).toBe(properties.length);
    expect(propertiesBySmoobuId.size).toBe(properties.length);
    for (const property of properties) {
      expect(propertiesById.get(property.propertyId)).toBe(property);
      expect(propertiesBySmoobuId.get(property.smoobuApartmentId)).toBe(property);
    }
  });
});

describe("another client's settings reach the output", () => {
  it("renders emails with that client's brand", () => {
    const input = {
      language: "en" as const,
      guestFirstName: "Ana",
      guestEmail: "ana@example.test",
      reservationPublicId: "KWL-TEST0001",
      propertyName: "Casa Acme",
      arrivalDate: "2027-03-01",
      departureDate: "2027-03-04",
      guests: 2,
    };
    const acme = renderBookingConfirmedEmail({ ...input, client: acmeClient });
    const kalawala = renderBookingConfirmedEmail(input);

    expect(acme.html).toContain('letter-spacing:1px">Acme Stays</span>');
    expect(acme.html).toContain("background:#111111");
    expect(acme.html).toContain("color:#222222");
    expect(acme.html).toContain("font-family:Georgia,serif");
    expect(acme.html).not.toContain("#0B3028");
    expect(acme.html).not.toContain("#294F44");

    expect(kalawala.html).toContain('letter-spacing:1px">Kalawala</span>');
    expect(kalawala.html).toContain("background:#0B3028");
  });

  it("applies that client's cancellation cutoff and check-in hour", () => {
    // 14:00 local (UTC-6) = 20:00Z, minus 72 hours.
    expect(cancellationDeadlineIso("2027-03-10", acmeClient.cancellation)).toBe("2027-03-07T20:00:00.000Z");
    // Kalawala: 15:00 local = 21:00Z, minus 24 hours.
    expect(cancellationDeadlineIso("2027-03-10")).toBe("2027-03-09T21:00:00.000Z");

    const session = {
      status: "booking_confirmed",
      ratePlan: "flexible",
      arrivalDate: "2027-03-10",
    } as Parameters<typeof evaluateCancellationEligibility>[0]["session"];
    const twoDaysBefore = Date.parse("2027-03-08T12:00:00Z");
    expect(evaluateCancellationEligibility({ session, nowMs: twoDaysBefore }).allowed).toBe(true);
    expect(
      evaluateCancellationEligibility({ session, nowMs: twoDaysBefore, policy: acmeClient.cancellation }).allowed
    ).toBe(false);
  });

  it("serves that client's bank details, contacts and listing URL from the deposit handoff route", async () => {
    const handler = createBookingApiHandler(createConfig(acmeClient));
    const response = await handler(depositHandoffRequest(acmeProperty.propertyId));
    const body = JSON.parse(response.body ?? "{}");

    expect(response.statusCode).toBe(200);
    expect(body.bankInfo.bankAccount.accountHolder).toBe("Acme SA");
    expect(body.instructions.contactMethods).toEqual([
      { type: "email", label: "hola@acme.test", url: "mailto:hola@acme.test" },
    ]);
    expect(body.bookingContext.property.listingUrl).toBe("/en/casas/casa-acme");
  });

  it("does not find Kalawala's properties through another client", async () => {
    const handler = createBookingApiHandler(createConfig(acmeClient));
    const response = await handler(depositHandoffRequest(kalawalaClient.properties[0].propertyId));

    expect(response.statusCode).toBe(404);
    expect(JSON.parse(response.body ?? "{}").error.code).toBe("deposit_context_not_found");
  });
});

function createConfig(client: ClientConfig): BookingApiConfig {
  return {
    client,
    allowedOrigins: ["https://acme.test"],
    maxBodyBytes: 64 * 1024,
    secrets: new MissingSecretProvider(),
    smoobu: {
      baseUrl: "https://login.smoobu.com",
      timeoutMs: 8_000,
      maxRetries: 3,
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
    bookingSessions: new InMemoryBookingSessionRepository(),
    hold: { defaultTtlMinutes: 60, idempotencyTtlMinutes: 1440, staleIdempotencyLockSeconds: 120 },
    abuseProtection: { enabled: false, captchaChallengesEnabled: false, maxTrackedBuckets: 100 },
    email: { fromAddress: "test@acme.test", region: "us-east-1", disabled: true },
    observability: { serviceName: "booking-api", environment: "test", logLevel: "silent", metricsEnabled: false },
  };
}

function depositHandoffRequest(propertyId: string): LambdaHttpRequest {
  return {
    version: "2.0",
    rawPath: "/api/deposit-handoff",
    queryStringParameters: { language: "en", propertyId },
    headers: { "user-agent": "Jest Browser" },
    requestContext: {
      http: { method: "GET", path: "/api/deposit-handoff", sourceIp: "203.0.113.20", userAgent: "Jest Browser" },
    },
  };
}
