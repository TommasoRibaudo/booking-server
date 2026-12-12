/**
 * Client isolation against a real Postgres: two clients, each with a property
 * and a booking, and every repository read, update and sweep checked from the
 * other client's side.
 *
 * Needs an empty database: set ISOLATION_DATABASE_URL (CI starts a Postgres 15
 * service for it). Without it the suite is skipped, so a plain `npm test` on
 * a laptop still works. The schema is rebuilt from migrations on every run.
 */

import * as fs from "fs";
import * as path from "path";
import { Pool } from "pg";
import { RdsBookingSessionRepository, BookingSessionRecord } from "./bookingSessions";
import { RdsHoldRepository, HoldRecord } from "./holds";
import { RdsPaymentRepository } from "./payments";
import { RdsWebhookEventRepository } from "./paypalWebhooks";
import { RdsPortalSessionRepository } from "./portalSessions";
import { RdsPropertyCatalogRepository } from "./propertyCatalogStore";
import { kalawalaProperties } from "./clients/kalawala/properties";
import { recordPageview } from "./siteMetrics";

const DATABASE_URL = process.env.ISOLATION_DATABASE_URL;
const describeIfDb = DATABASE_URL ? describe : describe.skip;

// Rebuilding the schema from every migration takes a few seconds, more while
// the other suites run alongside; jest's 5 s default failed whole suites.
jest.setTimeout(60_000);

const KALAWALA_PROPERTY = "b8a1f2e7-86d3-4c30-8f6a-8046a5f9a111"; // Casa Geco, seeded by 0010
const ACME_PROPERTY = "00000000-0000-4000-8000-00000000a001";

interface ClientFixture {
  id: string;
  sessions: RdsBookingSessionRepository;
  holds: RdsHoldRepository;
  payments: RdsPaymentRepository;
  webhooks: RdsWebhookEventRepository;
  portal: RdsPortalSessionRepository;
  session: BookingSessionRecord;
  hold: HoldRecord;
  portalToken: string;
}

describeIfDb("client isolation (real Postgres)", () => {
  let pool: Pool;
  let kalawala: ClientFixture;
  let acme: ClientFixture;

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

    await pool.query(`insert into clients (id, name, active) values ('acme', 'Acme Stays', true)`);
    await pool.query(
      `insert into properties (id, smoobu_apartment_id, canonical_slug, english_slug, spanish_slug,
         display_name_en, display_name_es, guest_capacity, client_id)
       values ($1, 990001, 'acme-1', 'acme-1', 'acme-1ES', 'Casa Acme', 'Casa Acme', 4, 'acme')`,
      [ACME_PROPERTY]
    );

    kalawala = await createBooking("kalawala", KALAWALA_PROPERTY, 7_000_001, "2031-03");
    acme = await createBooking("acme", ACME_PROPERTY, 7_000_002, "2031-03");
  });

  afterAll(async () => {
    await pool?.end();
  });

  async function createBooking(
    clientId: string,
    propertyId: string,
    smoobuReservationId: number,
    month: string
  ): Promise<ClientFixture> {
    const sessions = new RdsBookingSessionRepository(pool, clientId);
    const holds = new RdsHoldRepository(pool, clientId);
    const payments = new RdsPaymentRepository(pool, clientId);
    const webhooks = new RdsWebhookEventRepository(pool, clientId);
    const portal = new RdsPortalSessionRepository(pool, clientId);
    const price = {
      propertyId,
      currency: "USD",
      totalAmountCents: 30000,
      nightlyAverageCents: 10000,
      nights: 3,
      includesTaxes: true,
      rateSource: "smoobu" as const,
    };
    const arrivalDate = `${month}-10`;
    const departureDate = `${month}-13`;

    const quoted = await sessions.createQuotedSession({
      arrivalDate,
      departureDate,
      guests: 2,
      language: "en",
      quotedProperties: [price],
    });
    await sessions.markHoldCreating({
      bookingSessionId: quoted.id,
      propertyId,
      paymentMethod: "paypal",
      ratePlan: "flexible",
      price,
      guest: { firstName: "Ana", lastName: clientId, email: `${clientId}@example.test` },
      portalPasswordHash: "hash",
      // Already expired, so the expiry sweep has something to find.
      expiresAt: "2020-01-01T00:00:00.000Z",
    });
    const creating = await holds.createCreatingHold({
      bookingSessionId: quoted.id,
      propertyId,
      arrivalDate,
      departureDate,
      expiresAt: "2020-01-01T00:00:00.000Z",
      smoobuChannelId: 11,
      smoobuCreatePayloadHash: `payload-${clientId}`,
    });
    const hold = await holds.activateHold({ holdId: creating.id, smoobuReservationId });
    const session = await sessions.markHoldActive({ bookingSessionId: quoted.id, expiresAt: "2020-01-01T00:00:00.000Z" });
    await payments.createOrderPayment({
      bookingSessionId: quoted.id,
      paypalOrderId: `ORDER-${clientId}`,
      paypalRequestIdOrder: `order-${clientId}`,
      paypalRequestIdCapture: `capture-${clientId}`,
      currency: "USD",
      totalAmountCents: 30000,
    });
    await webhooks.insertIfNew({
      provider: "paypal",
      externalEventId: `EVT-${clientId}`,
      eventType: "PAYMENT.CAPTURE.COMPLETED",
      payloadHash: "p",
    });
    const portalToken = `portal-token-${clientId}`;
    await portal.createSession({
      bookingSessionId: session.id,
      reservationPublicId: session.reservationPublicId,
      token: portalToken,
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    await holds.reserveIdempotencyKey({
      scope: "booking.hold.create",
      key: `idem-${clientId}-0000000001`,
      requestHash: "h",
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      staleBefore: new Date(Date.now() - 60_000).toISOString(),
    });

    return { id: clientId, sessions, holds, payments, webhooks, portal, session, hold, portalToken };
  }

  async function snapshot(table: string, clientId: string): Promise<unknown[]> {
    const result = await pool.query(`select * from ${table} where client_id = $1 order by 1`, [clientId]);
    return result.rows;
  }

  it("tags every row with the client that wrote it", async () => {
    for (const table of ["booking_sessions", "holds", "payments", "webhook_events", "portal_sessions", "idempotency_keys"]) {
      const result = await pool.query(`select client_id, count(*)::int as n from ${table} group by 1 order by 1`);
      expect(result.rows).toEqual([
        { client_id: "acme", n: 1 },
        { client_id: "kalawala", n: 1 },
      ]);
    }
  });

  it("mints reservation ids with the client's own prefix", () => {
    expect(kalawala.session.reservationPublicId).toMatch(/^KWL-[A-Z2-9]{8}$/);
    expect(acme.session.reservationPublicId).toMatch(/^ACM-[A-Z2-9]{8}$/);
  });

  it("cannot read the other client's booking by any id", async () => {
    for (const [self, other] of [
      [kalawala, acme],
      [acme, kalawala],
    ]) {
      expect(await self.sessions.getById(other.session.id)).toBeUndefined();
      expect(await self.sessions.getByQuoteId(other.session.quoteId)).toBeUndefined();
      expect(await self.sessions.getByReservationPublicId(other.session.reservationPublicId)).toBeUndefined();
      expect(await self.holds.getByBookingSessionId(other.session.id)).toBeUndefined();
      expect(await self.holds.getBySmoobuReservationId(other.hold.smoobuReservationId!)).toBeUndefined();
      expect(await self.payments.getByBookingSessionId(other.session.id)).toBeUndefined();
      expect(
        await self.portal.getActiveSessionByToken({
          token: other.portalToken,
          reservationPublicId: other.session.reservationPublicId,
          now: new Date().toISOString(),
        })
      ).toBeUndefined();
      expect(await self.holds.getIdempotencyRecord("booking.hold.create", `idem-${other.id}-0000000001`)).toBeUndefined();

      // And still sees its own.
      expect((await self.sessions.getById(self.session.id))?.id).toBe(self.session.id);
    }
  });

  it("lists only its own rows", async () => {
    for (const [self, other] of [
      [kalawala, acme],
      [acme, kalawala],
    ]) {
      const sessions = await self.sessions.listByStatus("hold_active");
      expect(sessions.map((s) => s.id)).toEqual([self.session.id]);
      const payments = await self.payments.listByStatus("order_created");
      expect(payments.map((p) => p.bookingSessionId)).toEqual([self.session.id]);
      const overlapping = await self.holds.findOverlappingHolds({
        propertyId: other.hold.propertyId,
        arrivalDate: other.hold.arrivalDate,
        departureDate: other.hold.departureDate,
      });
      expect(overlapping).toEqual([]);
    }
  });

  it("cannot change the other client's rows", async () => {
    const acmeBefore = await Promise.all(
      ["booking_sessions", "holds", "payments", "webhook_events", "portal_sessions"].map((t) => snapshot(t, "acme"))
    );

    await expect(
      kalawala.sessions.markPaypalOrderCreated({ bookingSessionId: acme.session.id, paypalOrderId: "X" })
    ).rejects.toThrow();
    await expect(kalawala.sessions.markFailed({ bookingSessionId: acme.session.id, reason: "x" })).rejects.toThrow();
    await expect(
      kalawala.sessions.setDepositReceiptS3Key({ bookingSessionId: acme.session.id, s3Key: "x" })
    ).rejects.toThrow();
    await expect(kalawala.holds.expireHold(acme.hold.id)).rejects.toThrow();
    await expect(kalawala.holds.cancelHold(acme.hold.id)).rejects.toThrow();
    await expect(kalawala.holds.failHold({ holdId: acme.hold.id, reason: "x" })).rejects.toThrow();
    await kalawala.payments.markFailed(acme.session.id).catch(() => undefined);
    await kalawala.webhooks.markProcessed("paypal", "EVT-acme", "processed");
    await kalawala.portal.revokeSession({ token: acme.portalToken, revokedAt: new Date().toISOString() }).catch(() => undefined);

    const acmeAfter = await Promise.all(
      ["booking_sessions", "holds", "payments", "webhook_events", "portal_sessions"].map((t) => snapshot(t, "acme"))
    );
    expect(acmeAfter).toEqual(acmeBefore);
  });

  it("expiry sweep claims only its own holds", async () => {
    const expired = await kalawala.holds.listExpiredHolds(new Date().toISOString());
    expect(expired.map((h) => h.id)).toEqual([kalawala.hold.id]);
    const acmeHold = await acme.holds.getByBookingSessionId(acme.session.id);
    expect(acmeHold?.status).toBe("active");

    const acmeExpired = await acme.holds.listExpiredHolds(new Date().toISOString());
    expect(acmeExpired.map((h) => h.id)).toEqual([acme.hold.id]);
  });

  it("counts pageviews per client", async () => {
    const key = { day: "2031-01-01", path: "/", language: "en", deviceCategory: "mobile" as const, referrerCategory: "direct" as const };
    await recordPageview(pool, key, "kalawala");
    await recordPageview(pool, key, "kalawala");
    const result = await pool.query(`select client_id, pageview_count::int as n from site_pageview_counts`);
    expect(result.rows).toEqual([{ client_id: "kalawala", n: 2 }]);
  });

  it("rejects rows for a client that does not exist", async () => {
    const ghost = new RdsBookingSessionRepository(pool, "ghost");
    await expect(
      ghost.createQuotedSession({ arrivalDate: "2031-05-01", departureDate: "2031-05-02", guests: 1, language: "en" })
    ).rejects.toThrow(/foreign key/);
  });
  // The server reads its homes from the properties table. For Kalawala the
  // table must hold exactly the built-in list (migration 0024), or moving the
  // catalog to the database would change what guests see.
  it("stores Kalawala's homes exactly as the built-in list, in the same order", async () => {
    const stored = await new RdsPropertyCatalogRepository(pool, "kalawala").listEntries();
    expect(stored.map((entry) => entry.property)).toEqual(kalawalaProperties);
  });

  it("lists only the client's own homes", async () => {
    const stored = await new RdsPropertyCatalogRepository(pool, "acme").listEntries();
    expect(stored.map((entry) => entry.property.propertyId)).toEqual([ACME_PROPERTY]);
  });

  it("starts every home as live in Smoobu, with its Smoobu name", async () => {
    const result = await pool.query(
      `select smoobu_link, count(*)::int as n, count(smoobu_name)::int as named
       from properties where client_id = 'kalawala' group by smoobu_link`
    );
    expect(result.rows).toEqual([{ smoobu_link: "live", n: kalawalaProperties.length, named: kalawalaProperties.length }]);
  });

  it("requires missing_since exactly when a home is missing", async () => {
    await expect(
      pool.query(`update properties set smoobu_link = 'missing' where id = $1`, [ACME_PROPERTY])
    ).rejects.toThrow(/properties_missing_since_check/);
    await expect(
      pool.query(`update properties set smoobu_link = 'gone' where id = $1`, [ACME_PROPERTY])
    ).rejects.toThrow(/properties_smoobu_link_check/);
  });

  // The Smoobu sync's writes (propertySync.ts), on Acme's home so Kalawala's
  // rows stay as the earlier tests checked them.
  describe("Smoobu sync writes", () => {
    const now = "2031-07-01T12:00:00.000Z";

    it("can't touch another client's home", async () => {
      const kalawalaRepo = new RdsPropertyCatalogRepository(pool, "kalawala");
      expect(await kalawalaRepo.markMissing(ACME_PROPERTY, 990001, now)).toBe(false);
      expect(await kalawalaRepo.relink(ACME_PROPERTY, 990009, "x", now)).toBe(false);
      expect(await new RdsPropertyCatalogRepository(pool, "acme").getSmoobuLink(ACME_PROPERTY)).toBe("live");
    });

    it("marks missing once, then re-links to a new apartment id", async () => {
      const repo = new RdsPropertyCatalogRepository(pool, "acme");
      expect(await repo.markMissing(ACME_PROPERTY, 990001, now)).toBe(true);
      // A second instance applying the same plan changes nothing and reports nothing.
      expect(await repo.markMissing(ACME_PROPERTY, 990001, now)).toBe(false);
      expect(await repo.getSmoobuLink(ACME_PROPERTY)).toBe("missing");
      const missing = await pool.query(`select missing_since from properties where id = $1`, [ACME_PROPERTY]);
      expect(missing.rows[0].missing_since).not.toBeNull();

      expect(await repo.relink(ACME_PROPERTY, 990002, "Casa Acme", now)).toBe(true);
      expect(await repo.relink(ACME_PROPERTY, 990003, "Casa Acme", now)).toBe(false);
      const [entry] = await repo.listEntries();
      expect(entry).toMatchObject({ smoobuLink: "live", smoobuName: "Casa Acme" });
      expect(entry!.property.smoobuApartmentId).toBe(990002);
    });

    it("restores a home whose apartment came back, and records the name it is seen under", async () => {
      const repo = new RdsPropertyCatalogRepository(pool, "acme");
      await repo.markMissing(ACME_PROPERTY, 990002, now);
      expect(await repo.restore(ACME_PROPERTY, 990002, now)).toBe(true);
      await repo.markSeen([{ propertyId: ACME_PROPERTY, smoobuApartmentId: 990002, smoobuName: "[ACM] Casa Acme" }], now);
      const row = await pool.query(`select smoobu_link, smoobu_name, missing_since, last_seen_at from properties where id = $1`, [
        ACME_PROPERTY,
      ]);
      expect(row.rows[0]).toMatchObject({ smoobu_link: "live", smoobu_name: "[ACM] Casa Acme", missing_since: null });
      expect(row.rows[0].last_seen_at).not.toBeNull();
    });

    it("records unmapped apartments, reports only first sightings, and forgets them", async () => {
      const repo = new RdsPropertyCatalogRepository(pool, "acme");
      expect(await repo.recordUnmapped([{ id: 991001, name: "Casa Nueva" }, { id: 991002, name: "Casa Otra" }], now)).toEqual(
        expect.arrayContaining([991001, 991002])
      );
      expect(await repo.recordUnmapped([{ id: 991001, name: "Casa Nueva" }], now)).toEqual([]);
      // Another client may see the same apartment id in its own account.
      expect(await new RdsPropertyCatalogRepository(pool, "kalawala").recordUnmapped([{ id: 991001, name: "x" }], now)).toEqual([
        991001,
      ]);

      await repo.forgetUnmappedExcept([991002]);
      const rows = await pool.query(
        `select client_id, smoobu_apartment_id from smoobu_unmapped_apartments order by client_id, smoobu_apartment_id`
      );
      expect(rows.rows).toEqual([
        { client_id: "acme", smoobu_apartment_id: 991002 },
        { client_id: "kalawala", smoobu_apartment_id: 991001 },
      ]);
    });
  });
});
