/**
 * The complex/unit rule (migration 0026) against a real Postgres, including
 * requests racing at the same instant: Villas Colibri and its units, set up
 * the way Jaco's will be.
 *
 * Own database (see propertyAdmin.pg.test.ts for why). Skipped without
 * ISOLATION_DATABASE_URL.
 */

import * as fs from "fs";
import * as path from "path";
import { Pool } from "pg";
import { RdsBookingSessionRepository } from "./bookingSessions";
import { RdsHoldRepository } from "./holds";
import { PropertyAdminSmoobu, runPropertyCommand } from "./propertyAdmin";
import { RdsPropertyCatalogRepository } from "./propertyCatalogStore";

const DATABASE_URL = process.env.ISOLATION_DATABASE_URL;
const describeIfDb = DATABASE_URL ? describe : describe.skip;
const OWN_DATABASE = "property_families_test";

jest.setTimeout(60_000);

const COMPLEX = "00000000-0000-4000-8000-0000000c0000";
const UNIT1 = "00000000-0000-4000-8000-0000000c0001";
const UNIT2 = "00000000-0000-4000-8000-0000000c0002";
const UNIT3 = "00000000-0000-4000-8000-0000000c0003"; // standalone until a test makes it a unit
const OTHER = "00000000-0000-4000-8000-0000000d0001"; // another client's home
const GECO = "b8a1f2e7-86d3-4c30-8f6a-8046a5f9a111"; // Kalawala, seeded

const noSmoobu: PropertyAdminSmoobu = { listApartments: async () => [], getApartment: async () => undefined };

describeIfDb("complex and units (real Postgres)", () => {
  let pool: Pool;
  let holds: RdsHoldRepository;
  let sessions: RdsBookingSessionRepository;
  let night = 0;

  /** A fresh stay, far from every other test's. */
  function nextStay(nights = 3): { arrivalDate: string; departureDate: string } {
    const start = new Date(Date.UTC(2032, 0, 1) + night * 86_400_000 * 10);
    night += 1;
    const end = new Date(start.getTime() + nights * 86_400_000);
    return { arrivalDate: start.toISOString().slice(0, 10), departureDate: end.toISOString().slice(0, 10) };
  }

  async function hold(propertyId: string, stay: { arrivalDate: string; departureDate: string }, repo = holds, sessionRepo = sessions) {
    const session = await sessionRepo.createQuotedSession({ ...stay, guests: 2, language: "en", quotedProperties: [] });
    return repo.createCreatingHold({
      bookingSessionId: session.id,
      propertyId,
      ...stay,
      expiresAt: "2099-01-01T00:00:00.000Z",
      smoobuChannelId: 11,
      smoobuCreatePayloadHash: `payload-${propertyId}-${stay.arrivalDate}`,
    });
  }

  /** Both at the same instant; returns which property ids got their hold. */
  async function race(a: string, b: string, stay = nextStay()) {
    const results = await Promise.allSettled([hold(a, stay), hold(b, stay)]);
    for (const result of results) {
      if (result.status === "rejected") {
        expect(result.reason).toMatchObject({ statusCode: 409, code: "property_no_longer_available" });
      }
    }
    return results.map((result) => result.status === "fulfilled");
  }

  beforeAll(async () => {
    const admin = new Pool({ connectionString: DATABASE_URL });
    await admin.query(`drop database if exists ${OWN_DATABASE} with (force)`);
    await admin.query(`create database ${OWN_DATABASE}`);
    await admin.end();

    const url = new URL(DATABASE_URL!);
    url.pathname = `/${OWN_DATABASE}`;
    pool = new Pool({ connectionString: url.toString(), max: 20 });
    const dir = path.join(__dirname, "..", "migrations");
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
      await pool.query(fs.readFileSync(path.join(dir, file), "utf8"));
    }

    await pool.query(`insert into clients (id, name, active) values ('jaco', 'Jaco', true), ('acme', 'Acme', true)
       on conflict (id) do update set active = excluded.active`);
    const insert = (id: string, client: string, apartment: number, slug: string, parent: string | null) =>
      pool.query(
        `insert into properties (id, client_id, smoobu_apartment_id, canonical_slug, english_slug, spanish_slug,
           display_name_en, display_name_es, guest_capacity, parent_property_id)
         values ($1, $2, $3, $4, $4, $4 || 'ES', $4, $4, 4, $5)`,
        [id, client, apartment, slug, parent]
      );
    await insert(COMPLEX, "jaco", 770000, "villas-colibri-00", null);
    await insert(UNIT1, "jaco", 770001, "casa-colibri-01", COMPLEX);
    await insert(UNIT2, "jaco", 770002, "casa-colibri-02", COMPLEX);
    await insert(UNIT3, "jaco", 770003, "casa-colibri-03", null);
    await insert(OTHER, "acme", 780001, "acme-one", null);

    holds = new RdsHoldRepository(pool, "jaco");
    sessions = new RdsBookingSessionRepository(pool, "jaco");
  });

  afterAll(async () => {
    await pool?.end();
  });

  it("complex vs unit at the same instant: exactly one wins, every time", async () => {
    for (let round = 0; round < 25; round += 1) {
      const [complexWon, unitWon] = await race(COMPLEX, round % 2 ? UNIT1 : UNIT2);
      expect(Number(complexWon) + Number(unitWon)).toBe(1);
    }
  });

  it("two units at the same instant: both win (siblings don't block each other)", async () => {
    for (let round = 0; round < 10; round += 1) {
      expect(await race(UNIT1, UNIT2)).toEqual([true, true]);
    }
  });

  it("complex vs complex, and unit vs the same unit: exactly one wins", async () => {
    for (let round = 0; round < 10; round += 1) {
      const pair = round % 2 ? [COMPLEX, COMPLEX] : [UNIT1, UNIT1];
      const won = await race(pair[0]!, pair[1]!);
      expect(won.filter(Boolean)).toHaveLength(1);
    }
  });

  it("a unit booked first blocks the complex, and the complex booked first blocks every unit", async () => {
    let stay = nextStay();
    await hold(UNIT2, stay);
    await expect(hold(COMPLEX, stay)).rejects.toMatchObject({ code: "property_no_longer_available" });

    stay = nextStay();
    await hold(COMPLEX, stay);
    await expect(hold(UNIT1, stay)).rejects.toMatchObject({ code: "property_no_longer_available" });
    await expect(hold(UNIT2, stay)).rejects.toMatchObject({ code: "property_no_longer_available" });
  });

  it("a turnover day is not a clash", async () => {
    const stay = nextStay(3);
    await hold(COMPLEX, stay);
    await expect(hold(UNIT1, { arrivalDate: stay.departureDate, departureDate: nextStay().arrivalDate })).resolves.toBeDefined();
  });

  it.each([
    ["expires", (repo: RdsHoldRepository, id: string) => repo.expireHold(id)],
    ["is cancelled", (repo: RdsHoldRepository, id: string) => repo.cancelHold(id)],
    ["fails", (repo: RdsHoldRepository, id: string) => repo.failHold({ holdId: id, reason: "smoobu down" })],
  ])("every claim is released when the complex's hold %s", async (_label, release) => {
    const stay = nextStay();
    const complexHold = await hold(COMPLEX, stay);
    await expect(hold(UNIT1, stay)).rejects.toBeDefined();
    await release(holds, complexHold.id);
    await expect(hold(UNIT1, stay)).resolves.toBeDefined();
    await expect(hold(UNIT2, stay)).resolves.toBeDefined();
  });

  it("the expiry sweep releases claims too", async () => {
    const stay = nextStay();
    const session = await sessions.createQuotedSession({ ...stay, guests: 2, language: "en", quotedProperties: [] });
    await holds.createCreatingHold({
      bookingSessionId: session.id,
      propertyId: COMPLEX,
      ...stay,
      expiresAt: "2020-01-01T00:00:00.000Z",
      smoobuChannelId: 11,
      smoobuCreatePayloadHash: "sweep",
    });
    await holds.listExpiredHolds(new Date().toISOString());
    await expect(hold(UNIT1, stay)).resolves.toBeDefined();
  });

  it("a confirmed (converted) booking keeps its claims", async () => {
    const stay = nextStay();
    const complexHold = await hold(COMPLEX, stay);
    await holds.activateHold({ holdId: complexHold.id, smoobuReservationId: 990000 + night });
    await holds.convertHold({ holdId: complexHold.id, newSmoobuReservationId: 991000 + night, newSmoobuChannelId: 11 });
    await expect(hold(UNIT2, stay)).rejects.toMatchObject({ code: "property_no_longer_available" });
  });

  it("homes outside a family claim nothing: Kalawala's holds are untouched", async () => {
    const kalawala = new RdsHoldRepository(pool, "kalawala");
    const kalawalaSessions = new RdsBookingSessionRepository(pool, "kalawala");
    const created = await hold(GECO, nextStay(), kalawala, kalawalaSessions);
    const standalone = await hold(UNIT3, nextStay());
    const claims = await pool.query(`select 1 from hold_inventory_claims where hold_id = any($1::uuid[])`, [
      [created.id, standalone.id],
    ]);
    expect(claims.rowCount).toBe(0);
  });

  describe("joining and leaving a complex (npm run property set-parent)", () => {
    const run = (slug: string, parentSlug: string | null) =>
      runPropertyCommand(pool, "jaco", noSmoobu, { command: "set-parent", slug, parentSlug });

    it("refuses to join while the unit and the complex are booked on overlapping nights", async () => {
      const stay = nextStay();
      await hold(COMPLEX, stay);
      const unitHold = await hold(UNIT3, stay); // standalone: allowed
      await expect(run("casa-colibri-03", "villas-colibri-00")).rejects.toMatchObject({ code: "overlapping_bookings" });
      await holds.cancelHold(unitHold.id);
    });

    it("after joining, existing bookings on either side block the other", async () => {
      const complexStay = nextStay();
      const unitStay = nextStay();
      await hold(COMPLEX, complexStay);
      await hold(UNIT3, unitStay);

      await expect(run("casa-colibri-03", "villas-colibri-00")).resolves.toMatchObject({
        parentSet: { slug: "casa-colibri-03", parentSlug: "villas-colibri-00" },
      });
      await expect(hold(UNIT3, complexStay)).rejects.toMatchObject({ code: "property_no_longer_available" });
      await expect(hold(COMPLEX, unitStay)).rejects.toMatchObject({ code: "property_no_longer_available" });

      const [entry] = (await new RdsPropertyCatalogRepository(pool, "jaco").listEntries()).filter(
        (e) => e.property.slug === "casa-colibri-03"
      );
      expect(entry!.property.parentPropertyId).toBe(COMPLEX);
    });

    it("after leaving, they no longer block each other", async () => {
      const complexStay = nextStay();
      await hold(COMPLEX, complexStay);
      await run("casa-colibri-03", null);
      await expect(hold(UNIT3, complexStay)).resolves.toBeDefined();
    });

    it("keeps families one level deep and within one client", async () => {
      await expect(run("casa-colibri-01", "casa-colibri-02")).rejects.toMatchObject({ code: "invalid_parent" });
      await expect(run("villas-colibri-00", "casa-colibri-03")).rejects.toMatchObject({ code: "invalid_parent" });
      await expect(run("casa-colibri-03", "acme-one")).rejects.toMatchObject({ code: "unknown_home" });
      await expect(
        pool.query(`update properties set parent_property_id = $1 where id = $2`, [COMPLEX, OTHER])
      ).rejects.toThrow(/same client/);
      await expect(pool.query(`update properties set parent_property_id = id where id = $1`, [UNIT3])).rejects.toThrow(
        /properties_parent_not_self/
      );
    });
  });
});
