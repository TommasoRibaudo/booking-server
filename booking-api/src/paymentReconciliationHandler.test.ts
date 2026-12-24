/**
 * The reconciliation job picks the lookup by the client's card provider. A
 * Tilopay client never builds a PayPal client (it has no PayPal credentials).
 */

import { InMemoryBookingSessionRepository } from "./bookingSessions";
import { kalawalaClient } from "./clients/kalawala";
import type { ClientConfig } from "./clients/types";
import { InMemoryHoldRepository } from "./holds";
import { runReconciliation } from "./paymentReconciliationHandler";
import { InMemoryPaymentRepository } from "./payments";
import { StaticSecretProvider } from "./secrets";
import type { BookingApiConfig, BookingSecretProvider, ObservabilityLogger } from "./types";

const failingSecrets: BookingSecretProvider = {
  source: "missing",
  getSecrets: () => Promise.reject(new Error("no secrets should be read")),
};

function logger(): ObservabilityLogger {
  return { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
}

it("keeps reconciling PayPal when a client's Tilopay lookup fails", async () => {
  const both: ClientConfig = {
    ...kalawalaClient,
    id: "both",
    payments: { provider: "paypal", alsoAccept: [{ provider: "tilopay" }] },
  };
  const payments = new InMemoryPaymentRepository();
  payments.listTilopayByStatus = () => Promise.reject(new Error("tilopay table unavailable"));
  const secrets = new StaticSecretProvider({
    smoobuApiKey: "kalawala-smoobu-api-key",
    smoobuApiSecret: "kalawala-smoobu-api-secret",
    smoobuWebhookSecret: "kalawala-smoobu-webhook-secret",
    paypalClientId: "kalawala-paypal-client-id",
    paypalClientSecret: "kalawala-paypal-client-secret",
    paypalWebhookId: "kalawala-paypal-webhook-id",
    bookingEncryptionKeyBase64: Buffer.alloc(32, 7).toString("base64"),
    portalSessionSecret: "kalawala-portal-session-secret",
    rdsConnectionString: "postgres://booking_user:pw@db.example.com:5432/booking",
  });
  const config = {
    client: both,
    secrets,
    paypal: { baseUrl: "https://api-m.sandbox.paypal.com", timeoutMs: 10_000, orderReturnUrl: "", orderCancelUrl: "" },
    bookingSessions: new InMemoryBookingSessionRepository(),
    payments,
    holds: new InMemoryHoldRepository(),
  } as unknown as BookingApiConfig;
  const log = logger();
  const result = await runReconciliation(config, log, secrets);
  expect(result.providerErrors).toBe(1);
  expect(log.error).toHaveBeenCalledWith("tilopay_reconciliation_failed", { error: "tilopay table unavailable" });
});

it("reconciles a Tilopay client against Tilopay, without PayPal", async () => {
  const tilo: ClientConfig = { ...kalawalaClient, id: "tilo", payments: { provider: "tilopay" } };
  const config = {
    client: tilo,
    secrets: failingSecrets,
    bookingSessions: new InMemoryBookingSessionRepository(),
    payments: new InMemoryPaymentRepository(),
    holds: new InMemoryHoldRepository(),
  } as unknown as BookingApiConfig;
  // No Tilopay payment is waiting, so no lookup and no secret read happens.
  const result = await runReconciliation(config, logger(), failingSecrets);
  expect(result).toEqual({ processed: 0, confirmed: 0, markedFailed: 0, stillPending: 0, providerErrors: 0, errors: [] });
});
