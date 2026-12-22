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
import { RdsPortalSessionRepository } from "./portalSessions";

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
  // The deposit-hold cap (depositHolds.ts) counts with this query.
  it("counts open unpaid holds by payment method, guest email and expiry", async () => {
    const now = "2030-06-01T00:00:00.000Z";
    const count = (guestEmail?: string, at = now) =>
      sessions.countOpenUnpaidHolds({ paymentMethod: "paypal", ...(guestEmail ? { guestEmail } : {}), now: at });
    const before = await count();
    const beforeForGuest = await count("ana@example.test");

    await createHold(undefined);

    expect(await count()).toBe(before + 1);
    expect(await count("ANA@example.test")).toBe(beforeForGuest + 1);
    expect(await count("someone-else@example.test")).toBe(0);
    expect(await sessions.countOpenUnpaidHolds({ paymentMethod: "manual_deposit", now })).toBe(0);
    // Past the holds' expiry (2031-01-01) none is open any more.
    expect(await count(undefined, "2031-06-01T00:00:00.000Z")).toBe(0);
    // Another client never sees these.
    const other = new RdsBookingSessionRepository(pool, "jaco");
    expect(await other.countOpenUnpaidHolds({ paymentMethod: "paypal", now })).toBe(0);
  });

  // The per-reservation sign-in throttle (portalAuth.ts) counts in this table.
  it("counts failed sign-ins per reservation, inside the window, since the last success", async () => {
    const portal = new RdsPortalSessionRepository(pool, "kalawala");
    const hold = await createHold(undefined);
    const id = hold.reservationPublicId;
    const count = () => portal.countRecentFailedLogins({ reservationPublicId: id, windowSeconds: 900 });

    expect(await count()).toBe(0);

    for (let i = 0; i < 3; i++) {
      await portal.recordLoginAttempt({
        reservationPublicId: id,
        bookingSessionId: hold.id,
        success: false,
        failureReason: "password_mismatch",
        requestIp: "203.0.113.5",
        userAgent: "jest",
      });
    }
    // An id that matches no booking is counted too, on its own.
    await portal.recordLoginAttempt({ reservationPublicId: "KWL-NOSUCH01", success: false });

    expect(await count()).toBe(3);
    expect(await portal.countRecentFailedLogins({ reservationPublicId: "KWL-NOSUCH01", windowSeconds: 900 })).toBe(1);

    // Failures older than the window no longer count.
    await pool.query("update portal_login_attempts set created_at = now() - interval '1 hour' where booking_session_id = $1", [hold.id]);
    expect(await count()).toBe(0);

    // A success resets the count; only failures after it count.
    await pool.query("update portal_login_attempts set created_at = now() - interval '10 seconds' where booking_session_id = $1", [hold.id]);
    expect(await count()).toBe(3);
    await pool.query(
      "insert into portal_login_attempts (reservation_public_id_hash, booking_session_id, success, created_at) select reservation_public_id_hash, booking_session_id, true, now() - interval '5 seconds' from portal_login_attempts where booking_session_id = $1 limit 1",
      [hold.id]
    );
    expect(await count()).toBe(0);
    await portal.recordLoginAttempt({ reservationPublicId: id, bookingSessionId: hold.id, success: false });
    expect(await count()).toBe(1);
  });
});
