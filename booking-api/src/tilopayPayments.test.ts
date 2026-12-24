/**
 * Tilopay card payments end to end through the real handler: search, hold,
 * order, return/confirm, webhook and reconciliation, with Smoobu faked over
 * fetch and Tilopay faked behind its gateway interface.
 */

import { createBookingApiHandler } from "./app";
import { InMemoryBookingSessionRepository } from "./bookingSessions";
import { kalawalaClient } from "./clients/kalawala";
import type { ClientConfig } from "./clients/types";
import { StaticClientSecretEntry } from "./clientSecrets";
import { InMemoryHoldRepository } from "./holds";
import { InMemoryPaymentRepository } from "./payments";
import { InMemoryWebhookEventRepository } from "./paypalWebhooks";
import type { BookingProperty } from "./propertyCatalog";
import { StaticSecretProvider } from "./secrets";
import type { TilopayGateway, TilopayPaymentInput, TilopayTransaction } from "./tilopayClient";
import { reconcileTilopayPayments } from "./tilopayPayments";
import type { ApiResponse, BookingApiConfig, LambdaHttpRequest } from "./types";

const ORIGIN = "https://tilo.test";
const APARTMENT_ID = 301061;

class FakeTilopay implements TilopayGateway {
  readonly created: TilopayPaymentInput[] = [];
  readonly transactions: TilopayTransaction[] = [];
  consultCalls = 0;

  async createPayment(input: TilopayPaymentInput) {
    this.created.push(input);
    return { paymentUrl: `https://secure.tilopay.test/pay/${this.created.length}` };
  }

  async consult(orderNumber: string) {
    this.consultCalls += 1;
    return this.transactions.filter((transaction) => transaction.orderNumber === orderNumber);
  }

  pay(orderNumber: string, overrides: Partial<TilopayTransaction> = {}): TilopayTransaction {
    const transaction: TilopayTransaction = {
      transactionId: String(4300 + this.transactions.length),
      orderNumber,
      approved: true,
      code: "1",
      amountCents: 51000,
      currency: "USD",
      authCode: "123456",
      environment: "test",
      description: "Transacción aprobada",
      ...overrides,
    };
    this.transactions.push(transaction);
    return transaction;
  }
}

const property: BookingProperty = {
  propertyId: "00000000-0000-4000-8000-00000000b001",
  smoobuApartmentId: APARTMENT_ID,
  slug: "casa-tilo",
  name: "Casa Tilo",
  guestCapacity: 4,
  thumbnailUrl: "https://example.test/tilo.jpg",
  amenities: [],
};

function tiloClient(overrides: Partial<ClientConfig> = {}, environment: "test" | "production" = "test"): ClientConfig {
  return {
    ...kalawalaClient,
    id: "tilo",
    name: "Tilo Stays",
    properties: [property],
    reservationPrefix: "TIL",
    tokens: { portalType: "TIL-portal", signedType: "TIL-signed", signedKeyLabel: "til-signed-token-v1" },
    links: {
      bookPath: (language) => (language === "es" ? "/es/reservar" : "/en/book"),
      listingPath: (slug) => `/en/properties/${slug}/`,
    },
    payments: { provider: "tilopay" },
    settings: {
      allowedOrigins: [ORIGIN],
      bookingPageBaseUrl: "https://www.tilo.test",
      smoobu: { customerId: 9, holdChannelId: 11 },
      email: { fromAddress: "reservas@tilo.test" },
      tilopay: { environment },
    },
    ...overrides,
  };
}

const TILO_SECRETS = {
  smoobuApiKey: "tilo-smoobu-api-key-value",
  smoobuApiSecret: "tilo-smoobu-api-secret-value",
  smoobuWebhookSecret: "tilo-smoobu-webhook-secret-value",
  portalSessionSecret: "tilo-portal-session-secret-value",
  tilopayApiKey: "1234-5678-9012-3456-7890",
  tilopayApiUser: "tilo-api-user",
  tilopayApiPassword: "tilo-api-password",
};

function baseConfig(): BookingApiConfig {
  return {
    allowedOrigins: ["https://kalawala.test"],
    maxBodyBytes: 64 * 1024,
    enabledClientIds: ["tilo"],
    secrets: new StaticSecretProvider({
      smoobuApiKey: "kalawala-smoobu-api-key",
      smoobuApiSecret: "kalawala-smoobu-api-secret",
      smoobuWebhookSecret: "kalawala-smoobu-webhook-secret",
      paypalClientId: "kalawala-paypal-client-id",
      paypalClientSecret: "kalawala-paypal-client-secret",
      paypalWebhookId: "kalawala-paypal-webhook-id",
      bookingEncryptionKeyBase64: Buffer.alloc(32, 7).toString("base64"),
      portalSessionSecret: "kalawala-portal-session-secret",
      rdsConnectionString: "postgres://booking_user:pw@db.example.com:5432/booking",
    }),
    smoobu: {
      baseUrl: "https://login.smoobu.com",
      customerId: 1,
      timeoutMs: 8_000,
      maxRetries: 0,
      baseBackoffMs: 250,
      maxBackoffMs: 2_000,
      maxRateLimitDelayMs: 60_000,
      holdChannelId: 11,
    },
    paypal: { baseUrl: "https://api-m.sandbox.paypal.com", timeoutMs: 10_000, orderReturnUrl: "", orderCancelUrl: "" },
    bookingSessions: new InMemoryBookingSessionRepository(),
    holds: new InMemoryHoldRepository(),
    payments: new InMemoryPaymentRepository(),
    hold: { defaultTtlMinutes: 60, idempotencyTtlMinutes: 1440, staleIdempotencyLockSeconds: 120 },
    deposit: { holdTtlHours: 36, confirmTokenTtlHours: 168, staffConfirmBaseUrl: "https://api.tilo.test/prod" },
    abuseProtection: { enabled: false, captchaChallengesEnabled: false, maxTrackedBuckets: 100 },
    email: { fromAddress: "test@kalawala.com", region: "us-east-1", disabled: true },
    observability: { serviceName: "booking-api", environment: "test", logLevel: "silent", metricsEnabled: false },
  };
}

interface Setup {
  handler: ReturnType<typeof createBookingApiHandler>;
  tilopay: FakeTilopay;
  sessions: InMemoryBookingSessionRepository;
  holds: InMemoryHoldRepository;
  payments: InMemoryPaymentRepository;
  tiloConfig: BookingApiConfig;
}

function setup(client: ClientConfig = tiloClient(), logLevel: "silent" | "error" = "silent"): Setup {
  const tilopay = new FakeTilopay();
  const sessions = new InMemoryBookingSessionRepository();
  const holds = new InMemoryHoldRepository();
  const payments = new InMemoryPaymentRepository();
  const overrides: Partial<BookingApiConfig> = {
    bookingSessions: sessions,
    holds,
    payments,
    webhookEvents: new InMemoryWebhookEventRepository(),
    tilopayGateway: tilopay,
  };
  const base = { ...baseConfig(), observability: { ...baseConfig().observability, logLevel } };
  const handler = createBookingApiHandler(base, {
    clients: [kalawalaClient, client],
    clientSecretEntries: { tilo: new StaticClientSecretEntry(TILO_SECRETS, "test", { paypal: false }) },
    clientConfigOverrides: { tilo: overrides },
  });
  // The same pieces the handler uses, for calling the reconciliation job directly.
  const tiloConfig = { ...baseConfig(), client, ...overrides } as BookingApiConfig;
  return { handler, tilopay, sessions, holds, payments, tiloConfig };
}

let idempotency = 0;
function event(method: string, path: string, body?: unknown, origin = ORIGIN): LambdaHttpRequest {
  idempotency += 1;
  return {
    version: "2.0",
    rawPath: path,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(method === "POST" ? { "idempotency-key": `tilopay-test-idempotency-${idempotency}` } : {}),
      ...(origin ? { origin } : {}),
      "x-device-id": "device-tilopay-test",
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    requestContext: { http: { method, path, sourceIp: "203.0.113.70" } },
  };
}

function bodyOf(response: ApiResponse): Record<string, any> {
  return JSON.parse(response.body ?? "{}");
}

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const originalFetch = global.fetch;
beforeEach(() => {
  global.fetch = jest.fn(async (url: string | URL) => {
    const { hostname, pathname } = new URL(url.toString());
    if (hostname === "login.smoobu.com" && pathname === "/booking/checkApartmentAvailability") {
      return jsonResp({ availableApartments: [APARTMENT_ID], prices: { [APARTMENT_ID]: { price: 510, currency: "USD" } }, errorMessages: {} });
    }
    if (hostname === "login.smoobu.com" && pathname === "/api/reservations") {
      return jsonResp({ id: 987654 });
    }
    if (hostname === "login.smoobu.com" && pathname === "/api/reservations/987654") {
      return jsonResp({ id: 987654 });
    }
    return jsonResp({ detail: "unexpected" }, 500);
  }) as unknown as typeof fetch;
});
afterEach(() => {
  global.fetch = originalFetch;
});

async function holdDates(s: Setup, language: "en" | "es" = "en") {
  const search = await s.handler(
    event("POST", "/api/c/tilo/search", { arrivalDate: "2099-06-10", departureDate: "2099-06-14", guests: 2, language })
  );
  expect(search.statusCode).toBe(200);
  const searchBody = bodyOf(search);
  const hold = await s.handler(
    event("POST", "/api/c/tilo/holds", {
      quoteId: searchBody.quoteId,
      bookingSessionId: searchBody.bookingSessionId,
      propertyId: searchBody.properties[0].propertyId,
      paymentMethod: "tilopay",
      guest: { firstName: "Ana", lastName: "Mora", email: "ana@example.com", phone: "+50688888888", country: "CR" },
      portalPassword: "correct horse battery staple",
      termsAccepted: true,
    })
  );
  expect(hold.statusCode).toBe(200);
  return { bookingSessionId: searchBody.bookingSessionId as string, hold: bodyOf(hold) };
}

async function startPayment(s: Setup, language: "en" | "es" = "en") {
  const { bookingSessionId } = await holdDates(s, language);
  const order = await s.handler(event("POST", "/api/c/tilo/tilopay/order", { bookingSessionId }));
  expect(order.statusCode).toBe(200);
  return { bookingSessionId, order: bodyOf(order) };
}

function confirm(s: Setup, bookingSessionId: string, returnQuery: string) {
  return s.handler(event("POST", "/api/c/tilo/tilopay/confirm", { bookingSessionId, returnQuery }));
}

describe("Tilopay card payment", () => {
  it("holds the dates for a card payment and points the site at the payment step", async () => {
    const s = setup();
    const { bookingSessionId, hold } = await holdDates(s);
    expect(hold.nextAction).toBe("start_card_payment");
    expect(hold.booking.payment).toEqual({ method: "tilopay", status: "pending" });
    expect((await s.sessions.getById(bookingSessionId))?.paymentMethod).toBe("tilopay");
  });

  it("refuses a PayPal hold from a Tilopay client", async () => {
    const s = setup();
    const response = await s.handler(event("POST", "/api/c/tilo/holds", { paymentMethod: "paypal" }));
    expect(response.statusCode).toBe(422);
    expect(bodyOf(response).error.fieldErrors.paymentMethod).toEqual(["payment_method_must_be_tilopay"]);
  });

  it("starts the payment: Tilopay's page, the order id, and the site's own return page", async () => {
    const s = setup();
    const { bookingSessionId, order } = await startPayment(s);
    const session = await s.sessions.getById(bookingSessionId);

    expect(order).toMatchObject({
      paymentUrl: "https://secure.tilopay.test/pay/1",
      orderId: session?.reservationPublicId,
      booking: { bookingSessionId, status: "hold_active", price: { currency: "USD", totalAmountCents: 51000 } },
    });
    expect(s.tilopay.created[0]).toMatchObject({
      orderNumber: session?.reservationPublicId,
      amountCents: 51000,
      currency: "USD",
      redirectUrl: "https://tilo.test/en/book/return/",
      webhookUrl: "https://api.tilo.test/prod/api/c/tilo/webhooks/tilopay",
      customer: { firstName: "Ana", lastName: "Mora", email: "ana@example.com", country: "CR" },
    });
    expect(await s.payments.getByBookingSessionId(bookingSessionId)).toMatchObject({
      provider: "tilopay",
      status: "order_created",
      tilopayOrderNumber: session?.reservationPublicId,
    });
  });

  it("returns Spanish guests to the Spanish page, and ignores an origin the client doesn't own", async () => {
    const s = setup();
    const { bookingSessionId } = await holdDates(s, "es");
    await s.handler(event("POST", "/api/c/tilo/tilopay/order", { bookingSessionId }, "https://evil.test"));
    expect(s.tilopay.created[0].redirectUrl).toBe("https://www.tilo.test/es/reservar/return/");
  });

  it("gives a usable page again on a repeat call, under a number never used before", async () => {
    const s = setup();
    const { bookingSessionId, order } = await startPayment(s);
    const again = await s.handler(event("POST", "/api/c/tilo/tilopay/order", { bookingSessionId }));
    expect(again.statusCode).toBe(200);
    expect(bodyOf(again)).toMatchObject({ paymentUrl: "https://secure.tilopay.test/pay/2", orderId: `${order.orderId}-2` });
    expect(bodyOf(again).booking.reservationPublicId).toBe(order.orderId);
    expect(s.tilopay.created.map((input) => input.orderNumber)).toEqual([order.orderId, `${order.orderId}-2`]);
  });

  it("never repeats a number, for two requests at once or after Tilopay failed", async () => {
    const s = setup();
    const { bookingSessionId } = await holdDates(s);
    const createPayment = s.tilopay.createPayment.bind(s.tilopay);
    const asked: string[] = [];
    let fail = true;
    s.tilopay.createPayment = async (input) => {
      asked.push(input.orderNumber);
      if (fail) throw new Error("timeout");
      return createPayment(input);
    };
    const ask = () => s.handler(event("POST", "/api/c/tilo/tilopay/order", { bookingSessionId }));
    await ask();
    fail = false;
    const both = await Promise.all([ask(), ask()]);
    expect(both.map((response) => response.statusCode)).toEqual([200, 200]);
    expect(new Set(asked).size).toBe(3);
  });

  it.each([
    ["the first page, still open in another tab", ""],
    ["the second page", "-2"],
  ])("confirms a booking paid on %s", async (_label, suffix) => {
    const s = setup();
    const { bookingSessionId, order } = await startPayment(s);
    await s.handler(event("POST", "/api/c/tilo/tilopay/order", { bookingSessionId }));
    const paidOrder = `${order.orderId}${suffix}`;
    s.tilopay.pay(paidOrder);
    const response = await confirm(s, bookingSessionId, `code=1&order=${paidOrder}`);
    expect(response.statusCode).toBe(200);
    expect(bodyOf(response).booking).toMatchObject({ status: "booking_confirmed", reservationPublicId: order.orderId });
  });

  it("won't hand out a third page when the second was paid", async () => {
    const s = setup();
    const { bookingSessionId, order } = await startPayment(s);
    const ask = () => s.handler(event("POST", "/api/c/tilo/tilopay/order", { bookingSessionId }));
    await ask();
    s.tilopay.pay(`${order.orderId}-2`);
    expect(bodyOf(await ask()).error.code).toBe("booking_already_confirmed");
    expect(s.tilopay.created).toHaveLength(2);
  });

  it("refuses a return for a page this booking never had", async () => {
    const s = setup();
    const { bookingSessionId, order } = await startPayment(s);
    const response = await confirm(s, bookingSessionId, `code=1&order=${order.orderId}-2`);
    expect(bodyOf(response).error.code).toBe("payment_reference_mismatch");
  });

  it("confirms the booking once Tilopay itself reports the payment", async () => {
    const s = setup();
    const { bookingSessionId, order } = await startPayment(s);
    s.tilopay.pay(order.orderId);

    const response = await confirm(s, bookingSessionId, `code=1&order=${order.orderId}&tpt=4300&auth=123456&OrderHash=${"a".repeat(64)}`);
    expect(response.statusCode).toBe(200);
    expect(bodyOf(response)).toMatchObject({
      booking: { bookingSessionId, status: "booking_confirmed" },
      payment: { method: "tilopay", status: "captured", orderId: order.orderId, transactionId: "4300" },
    });
    expect((await s.sessions.getById(bookingSessionId))?.status).toBe("booking_confirmed");
    expect((await s.holds.getByBookingSessionId(bookingSessionId))?.status).toBe("converted");

    // Reloading the return page shows the same confirmation.
    const again = await confirm(s, bookingSessionId, `code=1&order=${order.orderId}`);
    expect(again.statusCode).toBe(200);
    expect(bodyOf(again).booking.status).toBe("booking_confirmed");
  });

  it("shows the guest portal a Tilopay payment, not a PayPal one", async () => {
    const s = setup();
    const { bookingSessionId, order } = await startPayment(s);
    s.tilopay.pay(order.orderId);
    await confirm(s, bookingSessionId, `code=1&order=${order.orderId}`);

    const login = await s.handler(
      event("POST", "/api/c/tilo/portal/login", {
        reservationPublicId: order.orderId,
        password: "correct horse battery staple",
        language: "en",
      })
    );
    expect(login.statusCode).toBe(200);
    const reservation = await s.handler({
      ...event("GET", `/api/c/tilo/portal/reservation/${order.orderId}`),
      headers: { origin: ORIGIN, authorization: `Bearer ${bodyOf(login).token}` },
    });
    expect(reservation.statusCode).toBe(200);
    expect(JSON.stringify(bodyOf(reservation))).not.toContain("paypal");
    expect(bodyOf(reservation)).toMatchObject({
      payment: { method: "tilopay", status: "captured", orderId: order.orderId, totalAmountCents: 51000 },
    });
  });

  it("passes the cardholder's address to Tilopay, and refuses a broken one", async () => {
    const s = setup();
    const { bookingSessionId } = await holdDates(s);
    const billingAddress = { address: " 100 Main St ", city: "Miami", state: "Florida", postalCode: "33101", country: "us" };
    const order = (billing: unknown) => s.handler(event("POST", "/api/c/tilo/tilopay/order", { bookingSessionId, billingAddress: billing }));

    const refused = await order({ ...billingAddress, city: "", country: "USA" });
    expect(refused.statusCode).toBe(422);
    expect(Object.keys(bodyOf(refused).error.fieldErrors)).toEqual(["billingAddress.city", "billingAddress.country"]);
    expect(s.tilopay.created).toHaveLength(0);

    expect((await order(billingAddress)).statusCode).toBe(200);
    expect(s.tilopay.created[0].billingAddress).toEqual({ address: "100 Main St", city: "Miami", state: "Florida", postalCode: "33101", country: "US" });
  });

  it("never confirms on the return alone", async () => {
    const s = setup();
    const { bookingSessionId, order } = await startPayment(s);
    // The query claims success; Tilopay has no such payment.
    const response = await confirm(s, bookingSessionId, `code=1&order=${order.orderId}&tpt=4300&auth=123456`);
    expect(response.statusCode).toBe(409);
    // Tilopay said approved, so the guest must not be asked to pay again.
    expect(bodyOf(response).error.code).toBe("payment_not_verified");
    expect((await s.sessions.getById(bookingSessionId))?.status).toBe("hold_active");
  });

  it("confirms on a reload once Tilopay's lookup catches up with an approved return", async () => {
    const s = setup();
    const { bookingSessionId, order } = await startPayment(s);
    const query = `code=1&order=${order.orderId}&tpt=4300&auth=123456`;
    expect(bodyOf(await confirm(s, bookingSessionId, query)).error.code).toBe("payment_not_verified");
    s.tilopay.pay(order.orderId);
    expect((await confirm(s, bookingSessionId, query)).statusCode).toBe(200);
    expect((await s.sessions.getById(bookingSessionId))?.status).toBe("booking_confirmed");
  });

  it("never tells a guest with an approved return to book again after the hold ended", async () => {
    const s = setup();
    const { bookingSessionId, order } = await startPayment(s);
    await s.sessions.markHoldExpired({ bookingSessionId });
    const response = await confirm(s, bookingSessionId, `code=1&order=${order.orderId}`);
    expect(bodyOf(response).error.code).toBe("payment_not_verified");
  });

  it.each([
    ["code=2&description=Declined", 402, "payment_declined"],
    ["wp_cancel=yes", 409, "payment_cancelled"],
    ["", 409, "payment_not_completed"],
  ])("answers an unpaid return %p with %p %p, keeping the hold", async (query, status, code) => {
    const s = setup();
    const { bookingSessionId, order } = await startPayment(s);
    s.tilopay.pay(order.orderId, { approved: false, code: "2" });
    const response = await confirm(s, bookingSessionId, query);
    expect(response.statusCode).toBe(status);
    expect(bodyOf(response).error.code).toBe(code);
    expect((await s.sessions.getById(bookingSessionId))?.status).toBe("hold_active");
  });

  it("refuses a return for another order", async () => {
    const s = setup();
    const { bookingSessionId } = await startPayment(s);
    const response = await confirm(s, bookingSessionId, "code=1&order=TIL-SOMEONEELSE");
    expect(bodyOf(response).error.code).toBe("payment_reference_mismatch");
  });

  it.each([
    ["a test payment on a live account", { environment: "test" as const }, "production" as const],
    ["a different amount", { amountCents: 100 }, "test" as const],
    ["a different currency", { currency: "CRC" }, "test" as const],
  ])("doesn't confirm %s", async (_label, transaction, environment) => {
    const s = setup(tiloClient({}, environment));
    const { bookingSessionId, order } = await startPayment(s);
    s.tilopay.pay(order.orderId, transaction);
    const response = await confirm(s, bookingSessionId, `code=1&order=${order.orderId}`);
    expect(response.statusCode).toBe(409);
    expect(bodyOf(response).error.code).toBe("payment_not_verified");
    expect((await s.sessions.getById(bookingSessionId))?.status).toBe("hold_active");
  });

  it("flags a payment that lands after the hold ended for a refund, never confirming it", async () => {
    const s = setup();
    const { bookingSessionId, order } = await startPayment(s);
    await s.sessions.markHoldExpired({ bookingSessionId });
    s.tilopay.pay(order.orderId);

    const response = await confirm(s, bookingSessionId, `code=1&order=${order.orderId}`);
    expect(response.statusCode).toBe(409);
    expect(bodyOf(response).error.code).toBe("payment_received_after_hold_expired");
    expect((await s.sessions.getById(bookingSessionId))?.status).toBe("hold_expired");
    expect((await s.payments.getByBookingSessionId(bookingSessionId))?.status).toBe("refund_flagged");
  });

  describe("a payment already given up on", () => {
    async function givenUp(s: Setup) {
      const started = await startPayment(s);
      await s.sessions.markHoldExpired({ bookingSessionId: started.bookingSessionId });
      await s.payments.markFailed(started.bookingSessionId);
      return started;
    }

    it("says so while Tilopay shows no payment", async () => {
      const s = setup();
      const { bookingSessionId } = await givenUp(s);
      const response = await confirm(s, bookingSessionId, "");
      expect(response.statusCode).toBe(409);
      expect(bodyOf(response).error.code).toBe("payment_already_failed");
    });

    it("still sees money that arrives afterwards, from the return or the webhook", async () => {
      const s = setup();
      const returned = await givenUp(s);
      s.tilopay.pay(returned.order.orderId);
      const response = await confirm(s, returned.bookingSessionId, `code=1&order=${returned.order.orderId}`);
      expect(bodyOf(response).error.code).toBe("payment_received_after_hold_expired");
      expect((await s.payments.getByBookingSessionId(returned.bookingSessionId))?.status).toBe("refund_flagged");

      const other = setup();
      const posted = await givenUp(other);
      other.tilopay.pay(posted.order.orderId);
      await other.handler(event("POST", "/api/c/tilo/webhooks/tilopay", { code: "1", order: posted.order.orderId, tpt: "4300" }, ""));
      expect((await other.payments.getByBookingSessionId(posted.bookingSessionId))?.status).toBe("refund_flagged");
    });
  });

  describe("alerts", () => {
    let errors: jest.SpyInstance;
    beforeEach(() => {
      errors = jest.spyOn(console, "error").mockImplementation(() => undefined);
    });
    afterEach(() => errors.mockRestore());

    /** Alert lines the "booking state transition failed" alarm counts. */
    function alarmLines(): Array<Record<string, unknown>> {
      return errors.mock.calls
        .map(([line]) => (typeof line === "string" && line.startsWith("{") ? JSON.parse(line) : {}))
        .filter((entry) => entry.eventType === "operational_alert" && entry.alertName === "booking_state_transition_failed");
    }

    const loud = () => setup(tiloClient(), "error");

    it("raises the alarm when the guest paid after the hold ended", async () => {
      const s = loud();
      const { bookingSessionId, order } = await startPayment(s);
      await s.sessions.markHoldExpired({ bookingSessionId });
      s.tilopay.pay(order.orderId);
      await confirm(s, bookingSessionId, `code=1&order=${order.orderId}`);
      expect(alarmLines()).toEqual([
        expect.objectContaining({ errorCode: "tilopay_paid_after_hold_released", client: "tilo", orderNumber: order.orderId }),
      ]);
    });

    it("raises the alarm when Tilopay reports a payment that doesn't match", async () => {
      const s = loud();
      const { bookingSessionId, order } = await startPayment(s);
      s.tilopay.pay(order.orderId, { amountCents: 100 });
      await confirm(s, bookingSessionId, `code=1&order=${order.orderId}`);
      expect(alarmLines()).toEqual([expect.objectContaining({ errorCode: "tilopay_approved_payment_rejected", client: "tilo" })]);
    });

    it("raises the alarm when the guest paid twice", async () => {
      const s = loud();
      const { bookingSessionId, order } = await startPayment(s);
      s.tilopay.pay(order.orderId);
      s.tilopay.pay(order.orderId);
      const response = await confirm(s, bookingSessionId, `code=1&order=${order.orderId}`);
      expect(response.statusCode).toBe(200);
      expect(alarmLines()).toEqual([expect.objectContaining({ errorCode: "tilopay_multiple_approved_payments" })]);
    });

    it("stays quiet for an ordinary payment", async () => {
      const s = loud();
      const { bookingSessionId, order } = await startPayment(s);
      s.tilopay.pay(order.orderId);
      await confirm(s, bookingSessionId, `code=1&order=${order.orderId}`);
      expect(alarmLines()).toEqual([]);
    });
  });

  it("won't hand out a second payment page once Tilopay took the money", async () => {
    const s = setup();
    const { bookingSessionId, order } = await startPayment(s);
    s.tilopay.pay(order.orderId);
    const response = await s.handler(event("POST", "/api/c/tilo/tilopay/order", { bookingSessionId }));
    expect(response.statusCode).toBe(409);
    expect(bodyOf(response).error.code).toBe("booking_already_confirmed");
    expect(s.tilopay.created).toHaveLength(1);
    expect((await s.sessions.getById(bookingSessionId))?.status).toBe("booking_confirmed");
  });
});

describe("Tilopay webhook", () => {
  it("confirms a paid booking, after asking Tilopay, once", async () => {
    const s = setup();
    const { bookingSessionId, order } = await startPayment(s);
    s.tilopay.pay(order.orderId);
    const payload = { code: "1", order: order.orderId, tpt: 4300, auth: "123456", OrderHash: "x" };

    const first = await s.handler(event("POST", "/api/c/tilo/webhooks/tilopay", payload, ""));
    expect(first.statusCode).toBe(200);
    expect((await s.sessions.getById(bookingSessionId))?.status).toBe("booking_confirmed");

    const consults = s.tilopay.consultCalls;
    const duplicate = await s.handler(event("POST", "/api/c/tilo/webhooks/tilopay", payload, ""));
    expect(duplicate.statusCode).toBe(200);
    expect(s.tilopay.consultCalls).toBe(consults);
  });

  // The first live payment was posted without application/json and got a 415.
  it.each([
    ["a form", "application/x-www-form-urlencoded", (o: string) => `code=1&order=${o}&tpt=4300&auth=123456&OrderHash=x`],
    ["JSON sent as text", "text/plain", (o: string) => JSON.stringify({ code: "1", order: o, tpt: 4300 })],
    ["JSON with no Content-Type", undefined, (o: string) => JSON.stringify({ code: 1, order: o, tpt: 4300 })],
    [
      "multipart",
      "multipart/form-data; boundary=X",
      (o: string) => ["code", "1", "order", o, "tpt", "4300"].reduce(
        (out, v, i, all) => (i % 2 ? out : `${out}--X\r\nContent-Disposition: form-data; name="${v}"\r\n\r\n${all[i + 1]}\r\n`), ""
      ) + "--X--\r\n",
    ],
  ])("confirms a paid booking from %s", async (_label, contentType, body) => {
    const s = setup();
    const { bookingSessionId, order } = await startPayment(s);
    s.tilopay.pay(order.orderId);
    const post = event("POST", "/api/c/tilo/webhooks/tilopay", {}, "");
    const headers: Record<string, string | undefined> = { ...post.headers, "content-type": contentType };
    if (!contentType) delete headers["content-type"];

    const response = await s.handler({ ...post, headers, body: body(order.orderId) });
    expect(response.statusCode).toBe(200);
    expect((await s.sessions.getById(bookingSessionId))?.status).toBe("booking_confirmed");
  });

  it.each(["", "[]", "null", "garbage"])("answers 200 to a body it can't use (%j)", async (body) => {
    const s = setup();
    const response = await s.handler({ ...event("POST", "/api/c/tilo/webhooks/tilopay", {}, ""), body });
    expect(response.statusCode).toBe(200);
  });

  it("finds the booking from a later page's order number", async () => {
    const s = setup();
    const { bookingSessionId, order } = await startPayment(s);
    await s.handler(event("POST", "/api/c/tilo/tilopay/order", { bookingSessionId }));
    s.tilopay.pay(`${order.orderId}-2`);
    await s.handler(event("POST", "/api/c/tilo/webhooks/tilopay", { code: "1", order: `${order.orderId}-2`, tpt: "4300" }, ""));
    expect((await s.sessions.getById(bookingSessionId))?.status).toBe("booking_confirmed");
  });

  it("does nothing for a claim Tilopay doesn't back", async () => {
    const s = setup();
    const { bookingSessionId, order } = await startPayment(s);
    const response = await s.handler(event("POST", "/api/c/tilo/webhooks/tilopay", { code: "1", order: order.orderId, tpt: 1 }, ""));
    expect(response.statusCode).toBe(200);
    expect((await s.sessions.getById(bookingSessionId))?.status).toBe("hold_active");
  });

  it("answers 200 for an order it doesn't know, so Tilopay doesn't count a failure", async () => {
    const s = setup();
    const response = await s.handler(event("POST", "/api/c/tilo/webhooks/tilopay", { code: "1", order: "TIL-UNKNOWN", tpt: 9 }, ""));
    expect(response.statusCode).toBe(200);
  });
});

describe("Tilopay reconciliation", () => {
  const silent = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };

  it("confirms a payment whose return and webhook were both lost", async () => {
    const s = setup();
    const { bookingSessionId, order } = await startPayment(s);
    s.tilopay.pay(order.orderId);
    const result = await reconcileTilopayPayments(s.tiloConfig, silent);
    expect(result).toMatchObject({ processed: 1, confirmed: 1 });
    expect((await s.sessions.getById(bookingSessionId))?.status).toBe("booking_confirmed");
  });

  it("leaves an unpaid order alone while its hold lasts, and fails it after", async () => {
    const s = setup();
    const { bookingSessionId } = await startPayment(s);
    expect(await reconcileTilopayPayments(s.tiloConfig, silent)).toMatchObject({ stillPending: 1 });

    await s.sessions.markHoldExpired({ bookingSessionId });
    expect(await reconcileTilopayPayments(s.tiloConfig, silent)).toMatchObject({ markedFailed: 1 });
    expect((await s.payments.getByBookingSessionId(bookingSessionId))?.status).toBe("failed");
  });
});

describe("cards switched off", () => {
  it("can't start a Tilopay payment, but one already made still confirms", async () => {
    const s = setup(tiloClient({ payments: { provider: "tilopay", cardEnabled: false } }));
    for (const path of ["/api/c/tilo/holds", "/api/c/tilo/tilopay/order"]) {
      const response = await s.handler(event("POST", path, {}));
      expect(response.statusCode).toBe(404);
    }
    const confirmResponse = await s.handler(
      event("POST", "/api/c/tilo/tilopay/confirm", { bookingSessionId: "00000000-0000-4000-8000-000000000001", returnQuery: "" })
    );
    // Reaches the handler (which doesn't know this booking), not "no such endpoint".
    expect(bodyOf(confirmResponse).error.message).toBe("Booking session was not found.");
  });
});

describe("Kalawala", () => {
  it("offers Tilopay beside PayPal, in production mode", () => {
    expect(kalawalaClient.payments).toEqual({
      provider: "paypal",
      alsoAccept: [{ provider: "tilopay", cardEnabled: true }],
      tilopayEnvironment: "production",
      tilopayInstallments: { enabled: true },
    });
  });

  it("takes Tilopay orders", async () => {
    const order = await setup().handler(event("POST", "/api/tilopay/order", {}, "https://kalawala.test"));
    expect(order.statusCode).not.toBe(404);
  });

  it("keeps Tilopay's confirm and webhook, so a payment under way still lands", async () => {
    const s = setup();
    const confirmResponse = await s.handler(
      event(
        "POST",
        "/api/tilopay/confirm",
        { bookingSessionId: "00000000-0000-4000-8000-000000000001", returnQuery: "" },
        "https://kalawala.test"
      )
    );
    expect(bodyOf(confirmResponse).error.message).toBe("Booking session was not found.");
    const webhook = await s.handler(event("POST", "/api/webhooks/tilopay", { order: "KWL-UNKNOWN0" }, ""));
    expect(webhook.statusCode).not.toBe(404);
  });
});

describe("a client that takes PayPal and Tilopay", () => {
  const both = () =>
    tiloClient({ payments: { provider: "paypal", alsoAccept: [{ provider: "tilopay" }] } });

  it("takes a Tilopay card payment from hold to confirmed booking", async () => {
    const s = setup(both());
    const { bookingSessionId, order } = await startPayment(s);
    expect(order.paymentUrl).toBe("https://secure.tilopay.test/pay/1");
    s.tilopay.pay(order.orderId);

    const response = await confirm(s, bookingSessionId, `code=1&order=${order.orderId}&tpt=4300&auth=123456`);
    expect(response.statusCode).toBe(200);
    expect(bodyOf(response)).toMatchObject({
      booking: { bookingSessionId, status: "booking_confirmed" },
      payment: { method: "tilopay", status: "captured", orderId: order.orderId },
    });
  });

  it("still makes PayPal holds when the guest picks PayPal", async () => {
    const s = setup(both());
    const search = bodyOf(
      await s.handler(event("POST", "/api/c/tilo/search", { arrivalDate: "2099-06-10", departureDate: "2099-06-14", guests: 2, language: "en" }))
    );
    const hold = await s.handler(
      event("POST", "/api/c/tilo/holds", {
        quoteId: search.quoteId,
        bookingSessionId: search.bookingSessionId,
        propertyId: search.properties[0].propertyId,
        paymentMethod: "paypal",
        guest: { firstName: "Ana", lastName: "Mora", email: "ana@example.com", phone: "+50688888888", country: "CR" },
        termsAccepted: true,
      })
    );
    expect(hold.statusCode).toBe(200);
    expect(bodyOf(hold).booking.payment.method).toBe("paypal");
    expect((await s.sessions.getById(search.bookingSessionId))?.paymentMethod).toBe("paypal");
  });

  it("returns the guest to the client's own site when the request has no allowed origin", async () => {
    const client = both();
    const s = setup({ ...client, links: { ...client.links, siteOrigin: "https://www.site.test" }, settings: { ...client.settings!, bookingPageBaseUrl: "" } });
    const { bookingSessionId } = await holdDates(s);
    const order = await s.handler(event("POST", "/api/c/tilo/tilopay/order", { bookingSessionId }, "https://elsewhere.test"));
    expect(order.statusCode).toBe(200);
    expect(s.tilopay.created[0]?.redirectUrl).toBe("https://www.site.test/en/book/return/");
  });

  it("names both providers when the hold asks for neither", async () => {
    const s = setup(both());
    const response = await s.handler(event("POST", "/api/c/tilo/holds", { paymentMethod: "bitcoin" }));
    expect(response.statusCode).toBe(422);
    expect(bodyOf(response).error.fieldErrors.paymentMethod).toEqual(["payment_method_must_be_paypal_or_tilopay"]);
  });

  it("stops new Tilopay payments when only Tilopay is switched off", async () => {
    const s = setup(tiloClient({ payments: { provider: "paypal", alsoAccept: [{ provider: "tilopay", cardEnabled: false }] } }));
    expect((await s.handler(event("POST", "/api/c/tilo/tilopay/order", {}))).statusCode).toBe(404);
    const hold = await s.handler(event("POST", "/api/c/tilo/holds", { paymentMethod: "tilopay" }));
    expect(bodyOf(hold).error.fieldErrors.paymentMethod).toEqual(["payment_method_must_be_paypal"]);
  });

  it("checks payments against the client's own Tilopay mode when it has no settings", async () => {
    const { tilopayEnvironmentFor } = await import("./clients");
    expect(tilopayEnvironmentFor({ payments: { provider: "paypal", tilopayEnvironment: "test" } })).toBe("test");
    expect(tilopayEnvironmentFor({ payments: { provider: "paypal" } })).toBe("production");
    expect(
      tilopayEnvironmentFor({
        payments: { provider: "paypal", tilopayEnvironment: "production" },
        settings: tiloClient().settings,
      })
    ).toBe("test");
  });
});

describe("a guest releasing their own hold", () => {
  const release = (s: Setup, bookingSessionId: string) =>
    s.handler(event("POST", `/api/c/tilo/holds/${bookingSessionId}/release`));
  const smoobuCancels = () =>
    (global.fetch as jest.Mock).mock.calls.filter(
      ([url, init]) => String(url).endsWith("/api/reservations/987654") && init?.method === "DELETE"
    ).length;

  it("frees the dates of an unpaid card hold, so the guest can pick another method", async () => {
    const s = setup();
    const { bookingSessionId, order } = await startPayment(s);

    const response = await release(s, bookingSessionId);
    expect(response.statusCode).toBe(200);
    expect(bodyOf(response)).toMatchObject({ bookingSessionId, reservationPublicId: order.orderId, status: "released" });
    expect(await s.sessions.getById(bookingSessionId)).toMatchObject({
      status: "cancelled",
      cancelledBy: "guest",
      cancellationReason: "guest_released_hold",
    });
    expect((await s.holds.getByBookingSessionId(bookingSessionId))?.status).toBe("cancelled");
    expect(smoobuCancels()).toBe(1);
    expect(s.tilopay.consultCalls).toBe(1);

    // A repeat call (double click, retry) is harmless.
    expect((await release(s, bookingSessionId)).statusCode).toBe(200);
    expect(smoobuCancels()).toBe(1);
  });

  it("releases a hold whose card payment was never started without asking Tilopay", async () => {
    const s = setup();
    const { bookingSessionId } = await holdDates(s);
    expect((await release(s, bookingSessionId)).statusCode).toBe(200);
    expect(s.tilopay.consultCalls).toBe(0);
  });

  it("keeps a hold Tilopay has already taken money for", async () => {
    const s = setup();
    const { bookingSessionId, order } = await startPayment(s);
    s.tilopay.pay(order.orderId);

    const response = await release(s, bookingSessionId);
    expect(response.statusCode).toBe(409);
    expect(bodyOf(response).error.code).toBe("payment_may_be_complete");
    expect((await s.sessions.getById(bookingSessionId))?.status).toBe("hold_active");
    expect(smoobuCancels()).toBe(0);
  });

  it("keeps the hold when Tilopay can't be asked", async () => {
    const s = setup();
    const { bookingSessionId } = await startPayment(s);
    s.tilopay.consult = async () => {
      throw new Error("tilopay down");
    };
    expect((await release(s, bookingSessionId)).statusCode).toBe(409);
    expect((await s.sessions.getById(bookingSessionId))?.status).toBe("hold_active");
  });

  it("refuses a confirmed booking", async () => {
    const s = setup();
    const { bookingSessionId, order } = await startPayment(s);
    s.tilopay.pay(order.orderId);
    await confirm(s, bookingSessionId, `code=1&order=${order.orderId}`);
    const cancelsBefore = smoobuCancels();

    const response = await release(s, bookingSessionId);
    expect(response.statusCode).toBe(409);
    expect(bodyOf(response).error.code).toBe("booking_already_confirmed");
    expect(smoobuCancels()).toBe(cancelsBefore);
  });

  it("answers 404 for an unknown booking", async () => {
    const s = setup();
    expect((await release(s, "00000000-0000-4000-8000-000000000999")).statusCode).toBe(404);
  });
});
