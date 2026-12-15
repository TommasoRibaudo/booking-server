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
import type { BookingApiConfig, BookingSecretProvider, ObservabilityLogger } from "./types";

const failingSecrets: BookingSecretProvider = {
  source: "missing",
  getSecrets: () => Promise.reject(new Error("no secrets should be read")),
};

function logger(): ObservabilityLogger {
  return { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
}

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
