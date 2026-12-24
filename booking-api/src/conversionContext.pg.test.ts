/**
 * A deposit sale is reported to Meta long after checkout, from the stored
 * session. Against a real Postgres, the checkout's page, IP address and browser
 * must survive the round trip, and stay empty when the caller passes none.
 *
 * Runs when ISOLATION_DATABASE_URL points at a server where it may create and
 * drop its own database.
 */

import * as fs from "fs";
import * as path from "path";
import { Pool } from "pg";
import { ConversionRequestContext, RdsBookingSessionRepository } from "./bookingSessions";

const DATABASE_URL = process.env.ISOLATION_DATABASE_URL;
const describeIfDb = DATABASE_URL ? describe : describe.skip;
const OWN_DATABASE = "conversion_context_test";

jest.setTimeout(60_000);

const PROPERTY = "b8a1f2e7-86d3-4c30-8f6a-8046a5f9a111"; // Casa Geco, seeded by 0010

describeIfDb("conversion request context (real Postgres)", () => {
  let pool: Pool;
  let sessions: RdsBookingSessionRepository;

  beforeAll(async () => {
    const admin = new Pool({ connectionString: DATABASE_URL });
    await admin.query(`drop database if exists ${OWN_DATABASE} with (force)`);
    await admin.query(`create database ${OWN_DATABASE}`);
    await admin.end();

    const url = new URL(DATABASE_URL!);
    url.pathname = `/${OWN_DATABASE}`;
    pool = new Pool({ connectionString: url.toString(), max: 5 });
    const dir = path.join(__dirname, "..", "migrations");
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
      await pool.query(fs.readFileSync(path.join(dir, file), "utf8"));
    }
    sessions = new RdsBookingSessionRepository(pool, "kalawala");
  });

  afterAll(async () => {
    await pool?.end();
  });

  async function readBackHold(conversionContext?: ConversionRequestContext) {
    const price = {
      propertyId: PROPERTY,
      currency: "USD",
      totalAmountCents: 30000,
      nightlyAverageCents: 10000,
      nights: 3,
      includesTaxes: true,
      rateSource: "smoobu" as const,
    };
    const quoted = await sessions.createQuotedSession({
      arrivalDate: "2031-04-10",
      departureDate: "2031-04-13",
      guests: 2,
      language: "en",
      quotedProperties: [price],
    });
    await sessions.markHoldCreating({
      bookingSessionId: quoted.id,
      propertyId: PROPERTY,
      paymentMethod: "manual_deposit",
      ratePlan: "flexible",
      price,
      guest: { firstName: "Ana", lastName: "Guest", email: "ana@example.test" },
      expiresAt: "2031-01-01T00:00:00.000Z",
      ...(conversionContext ? { marketingConsent: true, conversionContext } : {}),
    });
    return sessions.getById(quoted.id);
  }

  it("returns the stored context when the booking is read later", async () => {
    const context = {
      eventSourceUrl: "https://www.reservaskalawala.com/en/book/",
      clientIpAddress: "203.0.113.5",
      userAgent: "Guest Browser",
    };
    expect((await readBackHold(context))?.conversionContext).toEqual(context);
  });

  it("stores nothing when no context is passed", async () => {
    expect((await readBackHold())?.conversionContext).toBeUndefined();
  });
});
