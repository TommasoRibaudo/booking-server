/**
 * Tilopay's migrations (0028, 0030, 0031) and repository code against a real
 * Postgres. The migrations run the way scripts/migrate.js runs them in
 * production: every pending one in a single transaction. That is the case the
 * enum-label rule is about, so it is tested here rather than file by file.
 *
 * Own database. Skipped without ISOLATION_DATABASE_URL.
 */

import * as fs from "fs";
import * as path from "path";
import { Pool } from "pg";
import { RdsBookingSessionRepository } from "./bookingSessions";
import { RdsPaymentRepository } from "./payments";
import { RdsWebhookEventRepository } from "./paypalWebhooks";

const DATABASE_URL = process.env.ISOLATION_DATABASE_URL;
const describeIfDb = DATABASE_URL ? describe : describe.skip;
const OWN_DATABASE = "tilopay_payments_test";
/** The first migration that wasn't in production before Tilopay. */
const FIRST_TILOPAY_MIGRATION = "0028_";

jest.setTimeout(60_000);

describeIfDb("Tilopay payments (real Postgres)", () => {
  let pool: Pool;
  let jacoPayments: RdsPaymentRepository;
  let kalawalaPayments: RdsPaymentRepository;
  let jacoSessions: RdsBookingSessionRepository;
  let night = 0;

  async function session(client: "jaco" | "kalawala", method: "tilopay" | "paypal") {
    const start = new Date(Date.UTC(2033, 0, 1) + night * 86_400_000 * 10);
    night += 1;
    const repo = new RdsBookingSessionRepository(pool, client);
    const created = await repo.createQuotedSession({
      arrivalDate: start.toISOString().slice(0, 10),
      departureDate: new Date(start.getTime() + 3 * 86_400_000).toISOString().slice(0, 10),
      guests: 2,
      language: "en",
      quotedProperties: [],
    });
    await pool.query(`update booking_sessions set status = 'hold_active', payment_method = $2 where id = $1`, [created.id, method]);
    return created;
  }

  beforeAll(async () => {
    const admin = new Pool({ connectionString: DATABASE_URL });
    await admin.query(`drop database if exists ${OWN_DATABASE} with (force)`);
    await admin.query(`create database ${OWN_DATABASE}`);
    await admin.end();

    const url = new URL(DATABASE_URL!);
    url.pathname = `/${OWN_DATABASE}`;
    pool = new Pool({ connectionString: url.toString(), max: 5 });

    const dir = path.join(__dirname, "..", "migrations");
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
    const before = files.filter((f) => f < FIRST_TILOPAY_MIGRATION);
    const pending = files.filter((f) => f >= FIRST_TILOPAY_MIGRATION);
    for (const file of before) {
      await pool.query(fs.readFileSync(path.join(dir, file), "utf8"));
    }

    // A Kalawala PayPal payment that exists before the migrations, like production's.
    // Plain SQL: the repository's queries expect columns that later migrations add.
    const kalawalaSession = (
      await pool.query<{ id: string }>(
        `insert into booking_sessions (reservation_public_id, quote_id, status, language, arrival_date,
           departure_date, guests, quote_expires_at, payment_method, client_id)
         values ('KWL-PREMIGR8', 'qt_PREMIGRATION', 'hold_active', 'en', '2032-01-01', '2032-01-04', 2,
           now() + interval '1 hour', 'paypal', 'kalawala')
         returning id`
      )
    ).rows[0];
    await pool.query(
      `insert into payments (booking_session_id, provider, method, status, amount_cents, currency,
         paypal_order_id, paypal_order_request_id, paypal_capture_request_id)
       values ($1, 'paypal', 'paypal', 'order_created', 51000, 'USD', 'PP-ORDER-1', 'req-order-1', 'req-capture-1')`,
      [kalawalaSession.id]
    );

    // Every pending migration in one transaction, as scripts/migrate.js does.
    const client = await pool.connect();
    try {
      await client.query("begin");
      for (const file of pending) {
        await client.query(fs.readFileSync(path.join(dir, file), "utf8"));
      }
      await client.query("commit");
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }

    jacoPayments = new RdsPaymentRepository(pool, "jaco");
    kalawalaPayments = new RdsPaymentRepository(pool, "kalawala");
    jacoSessions = new RdsBookingSessionRepository(pool, "jaco");
  });

  afterAll(async () => {
    await pool?.end();
  });

  it("keeps the PayPal payment that was there before, readable as before", async () => {
    const [row] = (await pool.query<{ booking_session_id: string }>(`select booking_session_id from payments where paypal_order_id = 'PP-ORDER-1'`)).rows;
    const payment = await kalawalaPayments.getByBookingSessionId(row.booking_session_id);
    expect(payment).toMatchObject({ paypalOrderId: "PP-ORDER-1", status: "order_created", totalAmountCents: 51000 });
    expect(payment).not.toHaveProperty("provider");
    expect(await kalawalaPayments.listByStatus("order_created")).toHaveLength(1);
  });

  it("records, captures and lists a Tilopay payment for Jaco only", async () => {
    const s = await session("jaco", "tilopay");
    const created = await jacoPayments.startTilopayAttempt({
      bookingSessionId: s.id,
      orderNumber: s.reservationPublicId,
      currency: "usd",
      totalAmountCents: 51000,
    });
    expect(created).toMatchObject({ provider: "tilopay", status: "order_created", currency: "USD", tilopayOrderNumber: s.reservationPublicId });

    // A repeat request counts another page on the same record.
    const again = await jacoPayments.startTilopayAttempt({
      bookingSessionId: s.id,
      orderNumber: s.reservationPublicId,
      currency: "USD",
      totalAmountCents: 51000,
    });
    expect(again.id).toBe(created.id);
    expect([created.tilopayAttempts, again.tilopayAttempts]).toEqual([1, 2]);
    // Requests at the same moment never share a count.
    const attempt = { bookingSessionId: s.id, orderNumber: s.reservationPublicId, currency: "USD", totalAmountCents: 51000 };
    const raced = await Promise.all([1, 2, 3].map(() => jacoPayments.startTilopayAttempt(attempt)));
    expect(raced.map((p) => p.tilopayAttempts).sort()).toEqual([3, 4, 5]);
    await expect(kalawalaPayments.startTilopayAttempt(attempt)).rejects.toThrow();

    expect((await jacoPayments.listTilopayByStatus("order_created")).map((p) => p.id)).toContain(created.id);
    expect((await jacoPayments.listByStatus("order_created")).map((p) => p.id)).not.toContain(created.id);
    expect(await kalawalaPayments.getByBookingSessionId(s.id)).toBeUndefined();

    // Given up on after the hold ended: no new page, but money that arrives is still recorded.
    await jacoPayments.markFailed(s.id);
    await expect(jacoPayments.startTilopayAttempt(attempt)).rejects.toMatchObject({ code: "payment_already_exists" });

    const captured = await jacoPayments.markTilopayCaptured({
      bookingSessionId: s.id,
      transactionId: "4300",
      authCode: "123456",
      capturedAt: "2033-01-01T00:00:00.000Z",
    });
    expect(captured).toMatchObject({ status: "captured", tilopayTransactionId: "4300", tilopayAuthCode: "123456" });
    // Same transaction again: no-op.
    await expect(
      jacoPayments.markTilopayCaptured({ bookingSessionId: s.id, transactionId: "4300", authCode: "123456", capturedAt: "2033-01-01T00:00:00.000Z" })
    ).resolves.toMatchObject({ status: "captured" });

    const confirmed = await jacoSessions.markCardPaymentConfirmed({ bookingSessionId: s.id, confirmedAt: "2033-01-01T00:00:00.000Z" });
    expect(confirmed.status).toBe("booking_confirmed");
    expect(confirmed.paymentMethod).toBe("tilopay");
    await expect(jacoSessions.markCardPaymentConfirmed({ bookingSessionId: s.id, confirmedAt: "2033-01-01T00:00:00.000Z" })).rejects.toThrow();

    expect((await jacoPayments.markRefundFlagged({ bookingSessionId: s.id, flaggedAt: "2033-01-02T00:00:00.000Z" })).status).toBe(
      "refund_flagged"
    );
  });

  it("lets a guest release an unpaid hold, but never one with a receipt or another client's", async () => {
    const s = await session("jaco", "tilopay");
    const kalawalaSessions = new RdsBookingSessionRepository(pool, "kalawala");
    expect(await kalawalaSessions.markReleasedByGuest({ bookingSessionId: s.id, cancelledAt: "2033-01-01T00:00:00.000Z" })).toBeUndefined();

    const released = await jacoSessions.markReleasedByGuest({ bookingSessionId: s.id, cancelledAt: "2033-01-01T00:00:00.000Z" });
    expect(released).toMatchObject({ status: "cancelled", cancelledBy: "guest", cancellationReason: "guest_released_hold" });
    expect(await jacoSessions.markReleasedByGuest({ bookingSessionId: s.id, cancelledAt: "2033-01-01T00:00:00.000Z" })).toBeUndefined();

    const withReceipt = await session("jaco", "paypal");
    await pool.query(`update booking_sessions set payment_method = 'manual_deposit', deposit_receipt_s3_key = 'r.jpg' where id = $1`, [withReceipt.id]);
    expect(await jacoSessions.markReleasedByGuest({ bookingSessionId: withReceipt.id, cancelledAt: "2033-01-01T00:00:00.000Z" })).toBeUndefined();
  });

  it("won't confirm a PayPal session through the Tilopay transition", async () => {
    const s = await session("jaco", "paypal");
    await expect(jacoSessions.markCardPaymentConfirmed({ bookingSessionId: s.id, confirmedAt: "2033-01-01T00:00:00.000Z" })).rejects.toThrow();
  });

  it("refuses mixed or incomplete provider rows", async () => {
    const s = await session("jaco", "tilopay");
    const insert = (provider: string, method: string, orderNumber: string | null) =>
      pool.query(
        `insert into payments (booking_session_id, provider, method, status, amount_cents, currency, tilopay_order_number, client_id)
         values ($1, $2, $3, 'order_created', 100, 'USD', $4, 'jaco')`,
        [s.id, provider, method, orderNumber]
      );
    await expect(insert("tilopay", "tilopay", null)).rejects.toMatchObject({ constraint: "payments_provider_method_match" });
    await expect(insert("tilopay", "paypal", "JCO-X")).rejects.toMatchObject({ constraint: "payments_provider_method_match" });
    await expect(insert("paypal", "tilopay", "JCO-X")).rejects.toMatchObject({ constraint: "payments_provider_method_match" });
  });

  it("records Tilopay webhook events and drops duplicates", async () => {
    const events = new RdsWebhookEventRepository(pool, "jaco");
    const input = { provider: "tilopay" as const, externalEventId: "JCO-1:4300:1", eventType: "payment.approved", payloadHash: "hash" };
    expect((await events.insertIfNew(input)).inserted).toBe(true);
    expect((await events.insertIfNew(input)).inserted).toBe(false);
    await events.markProcessed("tilopay", input.externalEventId, "processed");
  });
});
