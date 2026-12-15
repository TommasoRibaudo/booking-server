/**
 * The reconciliation job only checks PayPal payments. A client on another
 * provider has no PayPal credentials, so its run must stop before building a
 * PayPal client.
 */

import { kalawalaClient } from "./clients/kalawala";
import type { ClientConfig } from "./clients/types";
import { runReconciliation } from "./paymentReconciliationHandler";
import type { BookingApiConfig, BookingSecretProvider, ObservabilityLogger } from "./types";

const failingSecrets: BookingSecretProvider = {
  source: "missing",
  getSecrets: () => Promise.reject(new Error("no secrets should be read")),
};

function logger(): ObservabilityLogger & { info: jest.Mock } {
  return { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } as never;
}

it("skips a client whose cards don't go through PayPal", async () => {
  const tilo: ClientConfig = { ...kalawalaClient, id: "tilo", payments: { provider: "tilopay" } };
  const log = logger();
  const result = await runReconciliation({ client: tilo, secrets: failingSecrets } as BookingApiConfig, log, failingSecrets);
  expect(result).toEqual({ processed: 0, confirmed: 0, markedFailed: 0, stillPending: 0, providerErrors: 0, errors: [] });
  expect(log.info).toHaveBeenCalledWith("payment_reconciliation_skipped", { reason: "client_not_on_paypal" });
});
