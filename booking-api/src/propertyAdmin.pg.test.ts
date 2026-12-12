/**
 * The property admin commands (npm run property) against a real Postgres, so
 * the SQL, constraints and per-client scoping are what production runs.
 *
 * Uses ISOLATION_DATABASE_URL like clientIsolation.pg.test.ts, but in a
 * database of its own: that suite drops its schema, and jest runs suites in
 * parallel. Skipped without the variable.
 */

import * as fs from "fs";
import * as path from "path";
import { Pool } from "pg";
import { PropertyAdminSmoobu, PropertyCommand, runPropertyCommand } from "./propertyAdmin";
import { RdsPropertyCatalogRepository } from "./propertyCatalogStore";
import type { SmoobuApartment } from "./smoobuApartments";

const DATABASE_URL = process.env.ISOLATION_DATABASE_URL;
const describeIfDb = DATABASE_URL ? describe : describe.skip;

// Rebuilding the schema from every migration takes a few seconds, more while
// the other suites run alongside; jest's 5 s default failed whole suites.
jest.setTimeout(60_000);
const OWN_DATABASE = "property_admin_test";

const GECO = { id: 301061, name: "Geco" };
const NOW = new Date("2031-05-01T10:00:00.000Z");

describeIfDb("property admin commands (real Postgres)", () => {
  let pool: Pool;
  let apartments: SmoobuApartment[];
  let details: Record<number, unknown>;

  const smoobu: PropertyAdminSmoobu = {
    listApartments: async () => apartments,
    getApartment: async (id) => details[id],
  };
  const run = (clientId: string, command: PropertyCommand) => runPropertyCommand(pool, clientId, smoobu, command, NOW);

  beforeAll(async () => {
    const admin = new Pool({ connectionString: DATABASE_URL });
    await admin.query(`drop database if exists ${OWN_DATABASE} with (force)`);
    await admin.query(`create database ${OWN_DATABASE}`);
    await admin.end();

    const url = new URL(DATABASE_URL!);
    url.pathname = `/${OWN_DATABASE}`;
    pool = new Pool({ connectionString: url.toString() });
    const dir = path.join(__dirname, "..", "migrations");
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
      await pool.query(fs.readFileSync(path.join(dir, file), "utf8"));
    }
    await pool.query(`insert into clients (id, name, active) values ('acme', 'Acme Stays', true)`);
  });

  afterAll(async () => {
    await pool?.end();
  });

  beforeEach(() => {
    apartments = [GECO];
    details = {};
  });

  it("refuses everything when Smoobu can't be read", async () => {
    const down: PropertyAdminSmoobu = { listApartments: async () => undefined, getApartment: async () => undefined };
    await expect(runPropertyCommand(pool, "acme", down, { command: "status" })).rejects.toMatchObject({ code: "smoobu_unavailable" });
  });

  describe("onboard", () => {
    const base = { command: "onboard" as const, thumbnailUrl: "https://example.com/jenga.jpg" };

    it("publishes a new listing with what Smoobu knows, and the API's catalog picks it up", async () => {
      apartments = [{ id: 880001, name: "[JCO] Casa Jenga" }];
      details = { 880001: { rooms: { maxOccupancy: 4 }, equipments: ["Wifi", "Air conditioning", "Kitchen", "Hair dryer"] } };
      await pool.query(
        `insert into smoobu_unmapped_apartments (client_id, smoobu_apartment_id, smoobu_name, first_seen_at, last_seen_at)
         values ('acme', 880001, '[JCO] Casa Jenga', now(), now())`
      );

      const result = await run("acme", { ...base, smoobuApartmentId: 880001, slug: "casa-jenga" });

      expect(result.onboarded).toMatchObject({
        slug: "casa-jenga",
        name: "Casa Jenga",
        guestCapacity: 4,
        amenities: [
          { code: "kitchen", label: "Private equipped kitchen" },
          { code: "ac", label: "A/C" },
          { code: "wifi", label: "WiFi" },
        ],
      });
      const [entry] = await new RdsPropertyCatalogRepository(pool, "acme").listEntries();
      expect(entry).toMatchObject({ smoobuLink: "live", smoobuName: "[JCO] Casa Jenga" });
      expect(entry!.property).toMatchObject({ slug: "casa-jenga", smoobuApartmentId: 880001, guestCapacity: 4 });
      const spanish = await pool.query(`select spanish_slug from properties where canonical_slug = 'casa-jenga'`);
      expect(spanish.rows[0].spanish_slug).toBe("casa-jengaES");
      const unmapped = await pool.query(`select 1 from smoobu_unmapped_apartments where smoobu_apartment_id = 880001`);
      expect(unmapped.rowCount).toBe(0);
      // Not Kalawala's: its catalog is unchanged.
      expect((await new RdsPropertyCatalogRepository(pool, "kalawala").listEntries()).map((e) => e.property.slug)).not.toContain(
        "casa-jenga"
      );
    });

    it("uses the given name, capacity and amenity labels over Smoobu's", async () => {
      apartments = [{ id: 880002, name: "jenga 2" }];
      details = { 880002: { rooms: { maxOccupancy: 2 } } };
      const result = await run("acme", {
        ...base,
        smoobuApartmentId: 880002,
        slug: "jenga-2",
        name: "Casa Jenga Dos",
        nameEs: "Casa Jenga Dos",
        guestCapacity: 3,
        amenities: ["wifi:100Mbps WiFi", "pet"],
      });
      expect(result.onboarded).toMatchObject({
        name: "Casa Jenga Dos",
        guestCapacity: 3,
        amenities: [
          { code: "wifi", label: "100Mbps WiFi" },
          { code: "pet", label: "Pet friendly" },
        ],
      });
      const order = await pool.query(`select canonical_slug from properties where client_id = 'acme' order by display_order`);
      expect(order.rows.map((r) => r.canonical_slug)).toEqual(["casa-jenga", "jenga-2"]);
    });

    it("writes nothing on a dry run", async () => {
      apartments = [{ id: 880003, name: "Casa Tres" }];
      details = { 880003: { rooms: { maxOccupancy: 2 } } };
      const result = await run("acme", { ...base, smoobuApartmentId: 880003, slug: "casa-tres", dryRun: true });
      expect(result).toMatchObject({ dryRun: true, wouldOnboard: { slug: "casa-tres", name: "Casa Tres" } });
      expect((await pool.query(`select 1 from properties where canonical_slug = 'casa-tres'`)).rowCount).toBe(0);
    });

    it.each([
      ["a listing not in this client's Smoobu", { smoobuApartmentId: 1, slug: "nope" }, "apartment_not_in_smoobu"],
      ["a slug with capitals or underscores", { smoobuApartmentId: 880004, slug: "Casa_Jenga" }, "invalid_slug"],
      ["a slug another client uses", { smoobuApartmentId: 880004, slug: "geco" }, "slug_taken"],
      ["a slug in Kalawala's style", { smoobuApartmentId: 880004, slug: "GecoES" }, "invalid_slug"],
      ["no capacity anywhere", { smoobuApartmentId: 880004, slug: "cuatro" }, "capacity_unknown"],
      ["an amenity we don't know", { smoobuApartmentId: 880004, slug: "cuatro", guestCapacity: 2, amenities: ["sauna"] }, "unknown_amenity"],
      ["a non-https thumbnail", { smoobuApartmentId: 880004, slug: "cuatro", thumbnailUrl: "http://x" }, "invalid_thumbnail"],
    ])("refuses %s", async (_label, fields, code) => {
      apartments = [{ id: 880004, name: "Casa Cuatro" }];
      await expect(run("acme", { ...base, ...fields } as PropertyCommand)).rejects.toMatchObject({ code });
    });

    it("keeps Kalawala's letters-and-digits rule", async () => {
      apartments = [{ id: 880010, name: "Casa Diez" }];
      await expect(run("kalawala", { ...base, smoobuApartmentId: 880010, slug: "casa-diez" })).rejects.toMatchObject({
        code: "invalid_slug",
      });
    });

    it("the database refuses a slug outside the client's rule", async () => {
      const insert = (client: string, slug: string, apartment: number) =>
        pool.query(
          `insert into properties (client_id, smoobu_apartment_id, canonical_slug, english_slug, spanish_slug,
             display_name_en, display_name_es, guest_capacity)
           values ($1, $2, $3, $3, $3 || 'ES', 'x', 'x', 2)`,
          [client, apartment, slug]
        );
      await expect(insert("kalawala", "casa-once", 880011)).rejects.toMatchObject({ constraint: "properties_slug_format" });
      await expect(insert("acme", "CasaOnce", 880011)).rejects.toMatchObject({ constraint: "properties_slug_format" });
      await expect(insert("acme", "casa--once", 880011)).rejects.toMatchObject({ constraint: "properties_slug_format" });
    });

    it("refuses a listing that is already a home", async () => {
      apartments = [{ id: 880001, name: "[JCO] Casa Jenga" }];
      await expect(run("acme", { ...base, smoobuApartmentId: 880001, slug: "other" })).rejects.toMatchObject({
        code: "apartment_already_linked",
      });
    });

    it("points to 'link' when the listing has a missing home's name", async () => {
      await pool.query(`update properties set smoobu_link = 'missing', missing_since = now() where canonical_slug = 'jenga-2'`);
      apartments = [{ id: 880005, name: "Jenga 2" }];
      details = { 880005: { rooms: { maxOccupancy: 2 } } };
      await expect(run("acme", { ...base, smoobuApartmentId: 880005, slug: "jenga-3" })).rejects.toMatchObject({
        code: "looks_like_a_readd",
      });
    });
  });

  describe("link", () => {
    it("brings a missing home back on a renamed re-add", async () => {
      // jenga-2 was marked missing by the previous test; re-added as something else.
      apartments = [{ id: 880006, name: "Casa Jenga II" }];
      const result = await run("acme", { command: "link", slug: "Jenga-2", smoobuApartmentId: 880006 });

      expect(result.linked).toEqual({
        slug: "jenga-2",
        previousSmoobuApartmentId: 880002,
        smoobuApartmentId: 880006,
        smoobuName: "Casa Jenga II",
      });
      const row = await pool.query(
        `select smoobu_link, smoobu_apartment_id, smoobu_name, missing_since from properties where canonical_slug = 'jenga-2'`
      );
      expect(row.rows[0]).toEqual({ smoobu_link: "live", smoobu_apartment_id: 880006, smoobu_name: "Casa Jenga II", missing_since: null });
    });

    it("links a live home whose listing is already gone from Smoobu, before the sync noticed", async () => {
      apartments = [{ id: 880007, name: "Jenga Nuevo" }]; // 880001 (casa-jenga) no longer listed
      const result = await run("acme", { command: "link", slug: "casa-jenga", smoobuApartmentId: 880007 });
      expect(result.linked).toMatchObject({ previousSmoobuApartmentId: 880001, smoobuApartmentId: 880007 });
    });

    it("refuses to move a home off a listing that is still in Smoobu", async () => {
      apartments = [{ id: 880007, name: "Jenga Nuevo" }, { id: 880008, name: "Another" }];
      await expect(run("acme", { command: "link", slug: "casa-jenga", smoobuApartmentId: 880008 })).rejects.toMatchObject({
        code: "home_still_live",
      });
    });

    it("refuses a listing another home uses, an unknown home, and another client's home", async () => {
      apartments = [{ id: 880006, name: "Casa Jenga II" }, { id: 880009, name: "x" }, GECO];
      await expect(run("acme", { command: "link", slug: "casa-jenga", smoobuApartmentId: 880006 })).rejects.toMatchObject({
        code: "apartment_already_linked",
      });
      await expect(run("acme", { command: "link", slug: "Nowhere", smoobuApartmentId: 880009 })).rejects.toMatchObject({
        code: "unknown_home",
      });
      await expect(run("acme", { command: "link", slug: "Geco", smoobuApartmentId: 880009 })).rejects.toMatchObject({
        code: "unknown_home",
      });
    });

    it("writes nothing on a dry run", async () => {
      await pool.query(`update properties set smoobu_link = 'missing', missing_since = now() where canonical_slug = 'jenga-2'`);
      apartments = [{ id: 880010, name: "Jenga again" }];
      const result = await run("acme", { command: "link", slug: "jenga-2", smoobuApartmentId: 880010, dryRun: true });
      expect(result).toMatchObject({ dryRun: true, wouldLink: { smoobuApartmentId: 880010 } });
      const row = await pool.query(`select smoobu_apartment_id from properties where canonical_slug = 'jenga-2'`);
      expect(row.rows[0].smoobu_apartment_id).toBe(880006);
    });
  });

  it("status lists homes, their state, and Smoobu listings no home uses", async () => {
    apartments = [{ id: 880007, name: "Jenga Nuevo" }, { id: 880011, name: "Brand new" }];
    const result = await run("acme", { command: "status" });
    expect(result.homes).toEqual([
      expect.objectContaining({ slug: "casa-jenga", link: "live", smoobuApartmentId: 880007, inSmoobu: true }),
      expect.objectContaining({ slug: "jenga-2", link: "missing", smoobuApartmentId: 880006, inSmoobu: false, missingSince: expect.any(String) }),
    ]);
    expect(result.unmatchedSmoobuListings).toEqual([{ id: 880011, name: "Brand new" }]);
  });
});
