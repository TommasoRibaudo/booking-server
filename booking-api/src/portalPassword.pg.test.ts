/**
 * The portal password is optional at checkout. Against a real Postgres, a hold
 * created without one must store no hash and no "set at" time, and a hold
 * created with one must store both.
 *
 * Needs an empty database: set ISOLATION_DATABASE_URL. Without it the suite is
 * skipped. The schema is rebuilt from migrations on every run.
 */

import * as fs from "fs";
import * as path from "path";
import { Pool } from "pg";
import { RdsBookingSessionRepository } from "./bookingSessions";

const DATABASE_URL = process.env.ISOLATION_DATABASE_URL;
const describeIfDb = DATABASE_URL ? describe : describe.skip;

jest.setTimeout(60_000);

const PROPERTY = "b8a1f2e7-86d3-4c30-8f6a-8046a5f9a111"; // Casa Geco, seeded by 0010

describeIfDb("optional portal password (real Postgres)", () => {
  let pool: Pool;
  let sessions: RdsBookingSessionRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: DATABASE_URL });
    await pool.query("drop schema if exists public cascade; create schema public;");
    const dir = path.join(__dirname, "..", "migrations");
    const client = await pool.connect();
    try {
      await client.query("begin");
      for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
        await client.query(fs.readFileSync(path.join(dir, file), "utf8"));
      }
      await client.query("commit");
    } finally {
      client.release();
    }
    sessions = new RdsBookingSessionRepository(pool, "kalawala");
  });

  afterAll(async () => {
    await pool?.end();
  });

  async function createHold(portalPasswordHash: string | undefined) {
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
    return sessions.markHoldCreating({
      bookingSessionId: quoted.id,
      propertyId: PROPERTY,
      paymentMethod: "paypal",
      ratePlan: "flexible",
      price,
      guest: { firstName: "Ana", lastName: "Guest", email: "ana@example.test" },
      ...(portalPasswordHash ? { portalPasswordHash } : {}),
      expiresAt: "2031-01-01T00:00:00.000Z",
    });
  }

  it("stores no hash and no set-at time when the guest skips the password", async () => {
    const record = await createHold(undefined);
    expect(record.status).toBe("hold_creating");
    expect(record.portalPasswordHash).toBeUndefined();
    expect(record.portalPasswordSetAt).toBeUndefined();
  });

  it("stores the hash and the set-at time when the guest sets one", async () => {
    const record = await createHold("scryptN16384r8p1hash");
    expect(record.portalPasswordHash).toBe("scryptN16384r8p1hash");
    expect(record.portalPasswordSetAt).toBeDefined();
  });
});
