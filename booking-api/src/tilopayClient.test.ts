import { createHmac } from "crypto";
import {
  computeTilopayOrderHash,
  HttpTilopayClient,
  parseTilopayAmountCents,
  parseTilopayReturn,
  phpNumberFormat2,
  tilopayAmount,
  tilopayHashMatches,
  TilopayPaymentInput,
  TilopayProviderError,
} from "./tilopayClient";

const CREDENTIALS = { apiKey: "1234-5678-9012-3456-7890", apiUser: "api-user-test", apiPassword: "api-password-test" };

interface Call {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function fakeFetch(handler: (path: string, body: Record<string, unknown>, call: number) => { status?: number; body: unknown }) {
  const calls: Call[] = [];
  const fetchFn = jest.fn(async (url: string, init: { headers: Record<string, string>; body?: string }) => {
    const body = JSON.parse(init.body ?? "{}");
    calls.push({ url, headers: init.headers, body });
    const path = new URL(url).pathname.replace("/api/v1", "");
    const reply = handler(path, body, calls.length);
    const status = reply.status ?? 200;
    return { ok: status >= 200 && status < 300, status, json: async () => reply.body };
  });
  return { fetchFn, calls };
}

const PAYMENT: TilopayPaymentInput = {
  orderNumber: "JCO-7H3K9QPA",
  amountCents: 123456,
  currency: "usd",
  redirectUrl: "https://www.jacovacation.com/en/book/return/",
  webhookUrl: "https://api.example.com/prod/api/c/jaco/webhooks/tilopay",
  language: "en",
  customer: { firstName: "Ana", lastName: "Mora", email: "ana@example.com", phone: "+50688888888", country: "cr" },
};

describe("HttpTilopayClient", () => {
  it("logs in, then asks for a hosted payment page with Tilopay's fields", async () => {
    const { fetchFn, calls } = fakeFetch((path) =>
      path === "/login"
        ? { body: { access_token: "token-1", token_type: "bearer", expires_in: 86400 } }
        : { body: { type: "100", html: "Use url redirect", url: "https://secure.tilopay.com/htmls/abc.html" } }
    );
    const client = new HttpTilopayClient({ credentials: CREDENTIALS, fetchFn });

    await expect(client.createPayment(PAYMENT)).resolves.toEqual({ paymentUrl: "https://secure.tilopay.com/htmls/abc.html?lng=en" });

    expect(calls[0]).toMatchObject({
      url: "https://app.tilopay.com/api/v1/login",
      body: { apiuser: "api-user-test", password: "api-password-test" },
    });
    expect(calls[1].url).toBe("https://app.tilopay.com/api/v1/processPayment");
    expect(calls[1].headers.Authorization).toBe("bearer token-1");
    expect(calls[1].body).toMatchObject({
      key: CREDENTIALS.apiKey,
      amount: "1234.56",
      currency: "USD",
      orderNumber: "JCO-7H3K9QPA",
      redirect: PAYMENT.redirectUrl,
      webhook: PAYMENT.webhookUrl,
      capture: "1",
      subscription: "0",
      platform: "api",
      hashVersion: "V2",
      billToFirstName: "Ana",
      billToLastName: "Mora",
      billToEmail: "ana@example.com",
      billToTelephone: "+50688888888",
      billToCountry: "CR",
    });
    // Every field Tilopay marks required is present.
    for (const field of ["billToAddress", "billToAddress2", "billToCity", "billToState", "billToZipPostCode"]) {
      expect(calls[1].body[field]).toEqual(expect.any(String));
    }
  });

  it("sends the business's billing address, and opens the page in the guest's language", async () => {
    const { fetchFn, calls } = fakeFetch((path) =>
      path === "/login"
        ? { body: { access_token: "token-1", expires_in: 86400 } }
        : { body: { type: "100", url: "https://securepayment.tilopay.com/?code=a+b/c==" } }
    );
    const client = new HttpTilopayClient({ credentials: CREDENTIALS, fetchFn });
    const billingAddress = { address: "Main St", address2: "Center", city: "Puerto Viejo", state: "CR-L", postalCode: "70403", country: "CR" };
    const customer = { ...PAYMENT.customer, country: "US" };

    await expect(client.createPayment({ ...PAYMENT, language: "es", customer, billingAddress })).resolves.toEqual({
      paymentUrl: "https://securepayment.tilopay.com/?code=a+b/c==&lng=es",
    });
    expect(calls[1].body).toMatchObject({
      billToAddress: "Main St",
      billToAddress2: "Center",
      billToCity: "Puerto Viejo",
      billToState: "CR-L",
      billToZipPostCode: "70403",
      billToCountry: "CR",
      billToEmail: "ana@example.com",
    });
  });

  it("reuses the token, and logs in again once when Tilopay says it expired", async () => {
    let logins = 0;
    let rejectNext = false;
    const { fetchFn, calls } = fakeFetch((path) => {
      if (path === "/login") {
        logins += 1;
        return { body: { access_token: `token-${logins}`, expires_in: 86400 } };
      }
      if (rejectNext) {
        rejectNext = false;
        return { status: 401, body: { error: "Unauthorized" } };
      }
      return { body: { type: "200", response: [] } };
    });
    const client = new HttpTilopayClient({ credentials: CREDENTIALS, fetchFn });

    await client.consult("JCO-1");
    await client.consult("JCO-1");
    expect(logins).toBe(1);

    rejectNext = true;
    await client.consult("JCO-1");
    expect(logins).toBe(2);
    expect(calls[calls.length - 1].headers.Authorization).toBe("bearer token-2");
  });

  it("refuses an answer that is not type 100, even with HTTP 200", async () => {
    const { fetchFn } = fakeFetch((path) =>
      path === "/login" ? { body: { access_token: "t", expires_in: 86400 } } : { body: { type: "300", message: "Invalid currency" } }
    );
    const client = new HttpTilopayClient({ credentials: CREDENTIALS, fetchFn });
    await expect(client.createPayment(PAYMENT)).rejects.toMatchObject({
      code: "provider_rejected",
      providerMessage: "Invalid currency",
    });
  });

  it("refuses a payment page that isn't https", async () => {
    const { fetchFn } = fakeFetch((path) =>
      path === "/login" ? { body: { access_token: "t", expires_in: 86400 } } : { body: { type: "100", url: "http://secure.tilopay.com/x" } }
    );
    await expect(new HttpTilopayClient({ credentials: CREDENTIALS, fetchFn }).createPayment(PAYMENT)).rejects.toBeInstanceOf(
      TilopayProviderError
    );
  });

  it("reads consult's attempts for the order, amounts in cents", async () => {
    const { fetchFn, calls } = fakeFetch((path) =>
      path === "/login"
        ? { body: { access_token: "t", expires_in: 86400 } }
        : {
            body: {
              type: "200",
              message: "",
              response: [
                { id_tilopay: 4300, orderNumber: "JCO-1", amount: "1234.56", currency: "usd", code: "1", auth: "123456", environment: "Test", response: "Transacción aprobada" },
                { id_tilopay: 4299, orderNumber: "JCO-1", amount: "1234.56", currency: "USD", code: "2", auth: "", environment: "Production" },
                { id_tilopay: 1, orderNumber: "JCO-OTHER", amount: "5.00", currency: "USD", code: "1", auth: "999999", environment: "Test" },
              ],
            },
          }
    );
    const transactions = await new HttpTilopayClient({ credentials: CREDENTIALS, fetchFn }).consult("JCO-1");

    expect(calls[1].body).toEqual({ key: CREDENTIALS.apiKey, orderNumber: "JCO-1" });
    expect(transactions).toEqual([
      {
        transactionId: "4300",
        orderNumber: "JCO-1",
        approved: true,
        code: "1",
        amountCents: 123456,
        currency: "USD",
        authCode: "123456",
        environment: "test",
        description: "Transacción aprobada",
      },
      expect.objectContaining({ transactionId: "4299", approved: false, environment: "production" }),
    ]);
  });

  it("recognises the order behind the prefix Tilopay adds, and no other order", async () => {
    const attempt = { amount: "360.00", currency: "USD", code: "1", auth: "123456", environment: "Test" };
    const { fetchFn } = fakeFetch((path) =>
      path === "/login"
        ? { body: { access_token: "t", expires_in: 86400 } }
        : {
            body: {
              type: "200",
              message: "success",
              response: [
                { ...attempt, id_tilopay: 6828113, orderNumber: "PFC033864-KWL-FXM6PQLB" },
                { ...attempt, id_tilopay: 2, orderNumber: "PFC033864-KWL-FXM6PQLB-2" },
                { ...attempt, id_tilopay: 3, orderNumber: "PFC033864-XKWL-FXM6PQLB" },
                { ...attempt, id_tilopay: 4, orderNumber: "PFC033864-JCO-KWL-FXM6PQLB" },
              ],
            },
          }
    );
    const transactions = await new HttpTilopayClient({ credentials: CREDENTIALS, fetchFn }).consult("KWL-FXM6PQLB");
    expect(transactions).toEqual([
      expect.objectContaining({ transactionId: "6828113", orderNumber: "KWL-FXM6PQLB", approved: true, amountCents: 36000 }),
    ]);
  });

  it("reads an unknown order as no attempts", async () => {
    const { fetchFn } = fakeFetch((path) =>
      path === "/login"
        ? { body: { access_token: "t", expires_in: 86400 } }
        : { body: { type: "400", message: "Order number: JCO-9 does not exist" } }
    );
    await expect(new HttpTilopayClient({ credentials: CREDENTIALS, fetchFn }).consult("JCO-9")).resolves.toEqual([]);
  });

  it("fails closed without credentials", () => {
    expect(() => new HttpTilopayClient({ credentials: { apiKey: "", apiUser: "u", apiPassword: "p" } })).toThrow(
      /not configured/
    );
  });

  it("reports a failed login as unavailable", async () => {
    const { fetchFn } = fakeFetch(() => ({ status: 401, body: { error: "Unauthorized" } }));
    await expect(new HttpTilopayClient({ credentials: CREDENTIALS, fetchFn }).consult("JCO-1")).rejects.toMatchObject({
      statusCode: 503,
      code: "provider_auth_failed",
    });
  });
});

describe("amounts", () => {
  it("formats cents as Tilopay's amount and back", () => {
    expect(tilopayAmount(123456)).toBe("1234.56");
    expect(tilopayAmount(50)).toBe("0.50");
    expect(parseTilopayAmountCents("1234.56")).toBe(123456);
    expect(parseTilopayAmountCents("1,234.5")).toBe(123450);
    expect(parseTilopayAmountCents("abc")).toBeNaN();
  });

  it("formats like PHP number_format($x, 2) for the hash", () => {
    expect(phpNumberFormat2(50)).toBe("0.50");
    expect(phpNumberFormat2(99999)).toBe("999.99");
    expect(phpNumberFormat2(123456)).toBe("1,234.56");
    expect(phpNumberFormat2(123456789)).toBe("1,234,567.89");
  });
});

describe("return and OrderHash", () => {
  it("reads the parameters of Tilopay's documented return", () => {
    const query =
      "code=1&description=Transaction%20is%20approved.&auth=123456&order=TPYS-881WROIBQA1405468&tpt=4300&crd=&tilopay-transaction=4300&OrderHash=B02927CB&returnData=Tilopay-dataReturn123456789&form_update=ok";
    expect(parseTilopayReturn(new URLSearchParams(query))).toEqual({
      code: "1",
      description: "Transaction is approved.",
      auth: "123456",
      order: "TPYS-881WROIBQA1405468",
      tpt: "4300",
      orderHash: "B02927CB",
      cancelled: false,
    });
  });

  it("reads the webhook's JSON body the same way", () => {
    expect(parseTilopayReturn({ code: "1", order: "JCO-1", tpt: 5782739, OrderHash: "abc" })).toMatchObject({
      code: "1",
      order: "JCO-1",
      tpt: "5782739",
      orderHash: "abc",
    });
  });

  it("computes the hash the way Tilopay's plugin does", () => {
    const hash = computeTilopayOrderHash({
      credentials: CREDENTIALS,
      tpt: "4300",
      orderNumber: "JCO-7H3K9QPA",
      amountCents: 123456,
      currency: "usd",
      code: "1",
      auth: "123456",
      email: " Ana.Mora+test@Example.com ",
    });
    // Written out by hand: PHP http_build_query encoding ("@" → %40, "+" → %2B,
    // the thousands comma → %2C), keys in the plugin's order.
    const message =
      "api_Key=1234-5678-9012-3456-7890&api_user=api-user-test&orderId=4300&external_orden_id=JCO-7H3K9QPA" +
      "&amount=1%2C234.56&currency=USD&responseCode=1&auth=123456&email=ana.mora%2Btest%40example.com";
    const expected = createHmac("sha256", "4300|1234-5678-9012-3456-7890|api-password-test").update(message).digest("hex");
    expect(hash).toBe(expected);
    expect(tilopayHashMatches(hash.toUpperCase(), hash)).toBe(true);
    expect(tilopayHashMatches("0".repeat(64), hash)).toBe(false);
    expect(tilopayHashMatches("short", hash)).toBe(false);
  });
});
