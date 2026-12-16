/**
 * The reminder query against real Postgres (interval arithmetic, the join, the
 * one-shot claim). Runs when ISOLATION_DATABASE_URL points at a server where it
 * may create and drop its own database.
 */
import * as fs from "fs";
import * as path from "path";
import { Pool } from "pg";
import { RdsBookingSessionRepository } from "./bookingSessions";
import { RdsHoldRepository } from "./holds";

const DATABASE_URL = process.env.ISOLATION_DATABASE_URL;
const describeIfDb = DATABASE_URL ? describe : describe.skip;
const OWN_DATABASE = "deposit_reminder_test";
const HOUR = 60 * 60 * 1000;

jest.setTimeout(60_000);

describeIfDb("deposit reminder query (real Postgres)", () => {
  let pool: Pool;
  let sessions: RdsBookingSessionRepository;
  let holds: RdsHoldRepository;
  let propertyId: string;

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
    holds = new RdsHoldRepository(pool, "kalawala");
    propertyId = (await pool.query<{ id: string }>(`select id from properties where client_id = 'kalawala' limit 1`)).rows[0].id;
  });

  afterAll(async () => {
    await pool?.end();
  });

  let seeded = 0;
  async function seed(paymentMethod: "manual_deposit" | "paypal", hoursAgo: number, lifetimeHours = 36) {
    // Each seed takes its own dates: the same home cannot be held twice.
    seeded += 1;
    const arrivalDate = `2099-05-${String(seeded * 3).padStart(2, "0")}`;
    const departureDate = `2099-05-${String(seeded * 3 + 2).padStart(2, "0")}`;
    const createdMs = Date.now() - hoursAgo * HOUR;
    const expiresAt = new Date(createdMs + lifetimeHours * HOUR).toISOString();
    const session = await sessions.createQuotedSession({
      arrivalDate,
      departureDate,
      guests: 2,
      language: "en",
      quotedProperties: [
        { propertyId, currency: "USD", totalAmountCents: 40000, nightlyAverageCents: 10000, nights: 4, includesTaxes: false, rateSource: "smoobu" },
      ],
    });
    const hold = await holds.createCreatingHold({
      bookingSessionId: session.id,
      propertyId,
      arrivalDate,
      departureDate,
      expiresAt,
      smoobuChannelId: 11,
      smoobuCreatePayloadHash: `hash-${session.id}`,
    });
    await holds.activateHold({ holdId: hold.id, smoobuReservationId: Math.floor(Math.random() * 1e9) });
    await sessions.markHoldCreating({
      bookingSessionId: session.id,
      propertyId,
      paymentMethod,
      ratePlan: "flexible",
      price: session.quotedProperties[0],
      guest: { firstName: "Ana", lastName: "Mora", email: "ana@example.com" },
      portalPasswordHash: "hash",
      expiresAt,
    });
    await sessions.markHoldActive({ bookingSessionId: session.id, expiresAt });
    await pool.query(`update holds set created_at = $2 where id = $1`, [hold.id, new Date(createdMs).toISOString()]);
    return { session, hold };
  }

  it("returns only deposit holds two thirds through, and claims each once", async () => {
    const due = await seed("manual_deposit", 25);
    await seed("manual_deposit", 10); // too early
    await seed("paypal", 25); // not a deposit
    const withReceipt = await seed("manual_deposit", 25);
    await sessions.setDepositReceiptS3Key({ bookingSessionId: withReceipt.session.id, s3Key: "r.jpg" });
    await seed("manual_deposit", 35.9); // under 15 minutes left

    const now = new Date().toISOString();
    expect((await holds.listDepositHoldsDueReminder(now)).map((h) => h.id)).toEqual([due.hold.id]);

    expect(await sessions.claimDepositReminder(due.session.id)).toBe(true);
    expect(await sessions.claimDepositReminder(due.session.id)).toBe(false);
    expect(await holds.listDepositHoldsDueReminder(now)).toEqual([]);
  });
});
