/**
 * Migration 0032 against a real Postgres: once the global unique rules are
 * gone, two clients can use the same idempotency key, receive the same webhook
 * event id and count the same pageview bucket, while each client on its own is
 * held to exactly the same rules as before.
 *
 * Own database. Skipped without ISOLATION_DATABASE_URL.
 */

import * as fs from "fs";
import * as path from "path";
import { Pool } from "pg";
import { RdsHoldRepository } from "./holds";
import { RdsWebhookEventRepository } from "./paypalWebhooks";
import { recordPageview } from "./siteMetrics";

const DATABASE_URL = process.env.ISOLATION_DATABASE_URL;
const describeIfDb = DATABASE_URL ? describe : describe.skip;
const OWN_DATABASE = "drop_global_uniques_test";

jest.setTimeout(60_000);

describeIfDb("per-client unique rules after 0032 (real Postgres)", () => {
  let pool: Pool;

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
    const before = files.filter((f) => f < "0032_");
    for (const file of before) {
      await pool.query(fs.readFileSync(path.join(dir, file), "utf8"));
    }
    await pool.query(`insert into clients (id, name, active) values ('acme', 'Acme Stays', true) on conflict do nothing`);

    // Rows that production already has when 0032 runs.
    await recordPageview(pool, bucket, "kalawala");
    await new RdsHoldRepository(pool, "kalawala").reserveIdempotencyKey(idempotency("before-0032-key-0001"));

    // 0032 runs on its own transaction, as migrate.js would run it.
    const client = await pool.connect();
    try {
      await client.query("begin");
      for (const file of files.filter((f) => f >= "0032_")) {
        await client.query(fs.readFileSync(path.join(dir, file), "utf8"));
      }
      await client.query("commit");
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
  });

  afterAll(async () => {
    await pool?.end();
  });

  const bucket = { day: "2031-01-01", path: "/", language: "en", deviceCategory: "mobile" as const, referrerCategory: "direct" as const };

  function idempotency(key: string) {
    return {
      scope: "POST /api/holds",
      key,
      requestHash: "hash",
      expiresAt: "2099-01-01T00:00:00.000Z",
      staleBefore: "2000-01-01T00:00:00.000Z",
    };
  }

  it("lets two clients use the same idempotency key, and still refuses a repeat within one client", async () => {
    const input = idempotency("shared-key-0000000001");
    await new RdsHoldRepository(pool, "kalawala").reserveIdempotencyKey(input);
    await new RdsHoldRepository(pool, "acme").reserveIdempotencyKey(input);
    await expect(new RdsHoldRepository(pool, "kalawala").reserveIdempotencyKey(input)).rejects.toThrow();

    const rows = await pool.query(`select client_id from idempotency_keys where idempotency_key = $1 order by client_id`, [input.key]);
    expect(rows.rows.map((r) => r.client_id)).toEqual(["acme", "kalawala"]);
  });

  it("records the same webhook event for two clients, once each", async () => {
    const event = { provider: "smoobu" as const, externalEventId: "smoobu-42", eventType: "reservation.updated", payloadHash: "h" };
    expect((await new RdsWebhookEventRepository(pool, "kalawala").insertIfNew(event)).inserted).toBe(true);
    expect((await new RdsWebhookEventRepository(pool, "acme").insertIfNew(event)).inserted).toBe(true);
    expect((await new RdsWebhookEventRepository(pool, "kalawala").insertIfNew(event)).inserted).toBe(false);
    expect((await new RdsWebhookEventRepository(pool, "acme").insertIfNew(event)).inserted).toBe(false);
  });

  it("counts the same pageview bucket per client, keeping the count from before", async () => {
    await recordPageview(pool, bucket, "kalawala");
    await recordPageview(pool, bucket, "acme");
    const rows = await pool.query(
      `select client_id, pageview_count::int as n from site_pageview_counts where day = '2031-01-01' order by client_id`
    );
    expect(rows.rows).toEqual([
      { client_id: "acme", n: 1 },
      { client_id: "kalawala", n: 2 },
    ]);
  });

  it("leaves exactly the per-client rules, and the pageview primary key on them", async () => {
    const indexes = await pool.query(
      `select indexname from pg_indexes
        where tablename in ('idempotency_keys', 'webhook_events', 'site_pageview_counts') and indexdef ilike '%unique%'
        order by indexname`
    );
    expect(indexes.rows.map((r) => r.indexname)).toEqual([
      "idempotency_keys_client_scope_key_uidx",
      "idempotency_keys_pkey", // the row id
      "site_pageview_counts_pk",
      "webhook_events_client_provider_dedupe_uidx",
      "webhook_events_client_provider_external_uidx",
      "webhook_events_pkey", // the row id
    ]);
    const pkey = await pool.query(
      `select pg_get_indexdef(indexrelid) as def from pg_index where indexrelid = 'site_pageview_counts_pk'::regclass`
    );
    expect(pkey.rows[0].def).toMatch(/\(client_id, day, path, language, device_category, referrer_category\)/);
  });
});
