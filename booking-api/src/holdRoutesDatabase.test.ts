/**
 * A server copy that has just started has no database repositories yet. Each
 * route that needs them must open the database itself: these two did not, so
 * they answered 503 until another request on the same copy had opened it.
 */

const query = jest.fn(async (): Promise<{ rows: unknown[]; rowCount: number }> => ({ rows: [], rowCount: 0 }));
const pool = { query, connect: async () => ({ query, release: () => undefined }) };
jest.mock("./db", () => ({ ...jest.requireActual("./db"), getPool: jest.fn(async () => pool) }));

import { createBookingApiHandler } from "./app";
import { loadConfig } from "./config";
import { StaticSecretProvider } from "./secrets";
import type { LambdaHttpRequest } from "./types";

const SESSION_ID = "00000000-0000-4000-8000-000000000001";

function freshServer() {
  const config = loadConfig({});
  config.secrets = new StaticSecretProvider({
    smoobuApiKey: "kalawala-smoobu-api-key-value",
    smoobuApiSecret: "kalawala-smoobu-api-secret-value",
    smoobuWebhookSecret: "kalawala-webhook-secret-value-0123456789",
    paypalClientId: "kalawala-paypal-client-id-value",
    paypalClientSecret: "kalawala-paypal-client-secret-value",
    paypalWebhookId: "kalawala-paypal-webhook-id-value",
    bookingEncryptionKeyBase64: Buffer.alloc(32, 7).toString("base64"),
    portalSessionSecret: "kalawala-portal-secret-value-0123456789",
    rdsConnectionString: "postgres://booking_user:pw@db.example.com:5432/booking",
  });
  return createBookingApiHandler(config);
}

function request(method: string, path: string): LambdaHttpRequest {
  return {
    version: "2.0",
    rawPath: path,
    headers: { "content-type": "application/json", "idempotency-key": "fresh-server-test-0001" },
    ...(method === "POST" ? { body: "{}" } : {}),
    requestContext: { http: { method, path, sourceIp: "203.0.113.60" } },
  };
}

it.each([
  ["reopening a hold", "GET", `/api/holds/${SESSION_ID}`],
  ["giving up a hold", "POST", `/api/holds/${SESSION_ID}/release`],
])("%s works as the first request on a fresh server", async (_name, method, path) => {
  const response = await freshServer()(request(method, path));
  expect(JSON.parse(String(response.body)).error.code).toBe("not_found");
  expect(response.statusCode).toBe(404);
});
