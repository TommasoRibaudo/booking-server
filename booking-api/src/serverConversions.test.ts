import { createHash } from "crypto";
import { BookingSessionRecord } from "./bookingSessions";
import {
  conversionContextFromRequest,
  createServerConversionReporter,
  DEFAULT_POSTHOG_HOST,
  deterministicUuid,
  reportServerConversion,
  ServerConversionConfig,
} from "./serverConversions";
import { ObservabilityLogger } from "./types";

const CONFIG: ServerConversionConfig = {
  ga4MeasurementId: "G-TEST123",
  ga4ApiSecret: "ga4-secret",
  metaPixelId: "1167925005402403",
  metaCapiAccessToken: "meta-token",
};

function createLogger(): ObservabilityLogger & { warnings: string[]; errors: string[] } {
  const warnings: string[] = [];
  const errors: string[] = [];
  return {
    warnings,
    errors,
    debug: () => undefined,
    info: () => undefined,
    warn: (message: string) => {
      warnings.push(message);
    },
    error: (message: string) => {
      errors.push(message);
    },
  };
}

function createSession(overrides: Partial<BookingSessionRecord> = {}): BookingSessionRecord {
  return {
    id: "11111111-2222-3333-4444-555555555555",
    reservationPublicId: "KWL-ABCD2345",
    quoteId: "qt_TEST",
    status: "booking_confirmed",
    language: "en",
    arrivalDate: "2099-06-10",
    departureDate: "2099-06-14",
    guests: 2,
    quoteExpiresAt: "2099-06-01T00:00:00.000Z",
    quotedProperties: [],
    propertyId: "prop-1",
    paymentMethod: "manual_deposit",
    currency: "USD",
    totalAmountCents: 51_000,
    guest: {
      firstName: "Ada",
      lastName: "Lovelace",
      email: "  ADA@Example.com ",
      phone: "+506 8463-2276",
      country: "CR",
    },
    marketingConsent: true,
    tracking: {
      gaClientId: "123.456",
      gaSessionId: "s-789",
      fbp: "fb.1.1.1",
      fbc: "fb.1.1.click",
    },
    createdAt: "2099-06-01T00:00:00.000Z",
    updatedAt: "2099-06-01T00:00:00.000Z",
    ...overrides,
  };
}

function okResponse(): Response {
  return { ok: true, status: 200 } as Response;
}

describe("createServerConversionReporter", () => {
  it("posts a GA4 purchase with client_id, session_id and transaction_id", async () => {
    const calls: Array<{ url: string; body: any }> = [];
    const fetchFn = jest.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(init.body as string) });
      return okResponse();
    });

    await createServerConversionReporter(CONFIG, createLogger(), fetchFn).reportPurchase(createSession());

    const ga4 = calls.find((call) => call.url.includes("google-analytics.com"));
    expect(ga4).toBeDefined();
    expect(ga4!.url).toContain("measurement_id=G-TEST123");
    expect(ga4!.url).toContain("api_secret=ga4-secret");
    expect(ga4!.body.client_id).toBe("123.456");
    expect(ga4!.body.events[0].name).toBe("purchase");
    expect(ga4!.body.events[0].params.session_id).toBe("s-789");
    // GA4 dedupes purchase on transaction_id, which is what makes it safe to
    // report from the capture path, the webhook and the reconciliation sweep.
    expect(ga4!.body.events[0].params.transaction_id).toBe("KWL-ABCD2345");
    expect(ga4!.body.events[0].params.value).toBe(510);
    expect(ga4!.body.events[0].params.currency).toBe("USD");
  });

  it("posts a Meta Purchase whose event_id matches the browser's dedup key", async () => {
    const calls: Array<{ url: string; body: any }> = [];
    const fetchFn = jest.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(init.body as string) });
      return okResponse();
    });

    await createServerConversionReporter(CONFIG, createLogger(), fetchFn).reportPurchase(createSession());

    const meta = calls.find((call) => call.url.includes("graph.facebook.com"));
    expect(meta).toBeDefined();
    const event = meta!.body.data[0];
    expect(event.event_name).toBe("Purchase");
    // BookingAnalytics.service.ts sends eventID: reservationPublicId. If these
    // ever diverge, Meta counts every booking twice.
    expect(event.event_id).toBe("KWL-ABCD2345");
    expect(event.custom_data.value).toBe(510);
    expect(event.custom_data.order_id).toBe("KWL-ABCD2345");
  });

  it("uses the browser's dedup keys for the upper funnel too", async () => {
    const seen: Record<string, string> = {};
    const fetchFn = jest.fn(async (url: string, init: RequestInit) => {
      if (url.includes("graph.facebook.com")) {
        const event = JSON.parse(init.body as string).data[0];
        seen[event.event_name] = event.event_id;
      }
      return okResponse();
    });

    const reporter = createServerConversionReporter(CONFIG, createLogger(), fetchFn);
    const session = createSession({ paymentMethod: "paypal" });
    await reporter.reportBeginCheckout(session);
    await reporter.reportAddPaymentInfo(session);

    expect(seen.InitiateCheckout).toBe("qt_TEST");
    expect(seen.AddPaymentInfo).toBe("qt_TEST-paypal");
  });

  it("hashes email and phone and never sends them in clear", async () => {
    let metaBody: any;
    const fetchFn = jest.fn(async (url: string, init: RequestInit) => {
      if (url.includes("graph.facebook.com")) {
        metaBody = JSON.parse(init.body as string);
      }
      return okResponse();
    });

    await createServerConversionReporter(CONFIG, createLogger(), fetchFn).reportPurchase(createSession());

    const userData = metaBody.data[0].user_data;
    // Normalised (trimmed + lowercased) before hashing, or the hash misses.
    expect(userData.em).toEqual([
      createHash("sha256").update("ada@example.com", "utf8").digest("hex"),
    ]);
    // Digits only — punctuation must be stripped from the phone first.
    expect(userData.ph).toEqual([createHash("sha256").update("50684632276", "utf8").digest("hex")]);

    const serialised = JSON.stringify(metaBody);
    expect(serialised).not.toContain("ADA@Example.com");
    expect(serialised).not.toContain("ada@example.com");
    expect(serialised).not.toContain("8463");
  });

  it("sends nothing when the guest did not grant marketing consent", async () => {
    const fetchFn = jest.fn(async () => okResponse());

    await createServerConversionReporter(CONFIG, createLogger(), fetchFn).reportPurchase(
      createSession({ marketingConsent: false })
    );

    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("fails closed when consent is absent rather than explicitly false", async () => {
    const fetchFn = jest.fn(async () => okResponse());
    const session = createSession();
    delete session.marketingConsent;

    await createServerConversionReporter(CONFIG, createLogger(), fetchFn).reportPurchase(session);

    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("sends nothing when no attribution identifiers were captured", async () => {
    const fetchFn = jest.fn(async () => okResponse());

    await createServerConversionReporter(CONFIG, createLogger(), fetchFn).reportPurchase(
      createSession({ tracking: undefined })
    );

    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("no-ops when neither provider is configured", async () => {
    const fetchFn = jest.fn(async () => okResponse());

    await createServerConversionReporter({}, createLogger(), fetchFn).reportPurchase(createSession());

    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("reports to Meta alone when GA4 is unconfigured", async () => {
    const urls: string[] = [];
    const fetchFn = jest.fn(async (url: string) => {
      urls.push(url);
      return okResponse();
    });

    await createServerConversionReporter(
      { metaPixelId: "123", metaCapiAccessToken: "token" },
      createLogger(),
      fetchFn
    ).reportPurchase(createSession());

    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain("graph.facebook.com");
  });

  it("never throws when the provider call fails", async () => {
    const logger = createLogger();
    const fetchFn = jest.fn(async () => {
      throw new Error("network down");
    });

    await expect(
      createServerConversionReporter(CONFIG, logger, fetchFn).reportPurchase(createSession())
    ).resolves.toBeUndefined();

    expect(logger.warnings).toContain("server_conversion_failed");
  });

  it("logs but does not throw when a provider returns a non-2xx", async () => {
    const logger = createLogger();
    const fetchFn = jest.fn(async () => ({ ok: false, status: 400 }) as Response);

    await expect(
      createServerConversionReporter(CONFIG, logger, fetchFn).reportPurchase(createSession())
    ).resolves.toBeUndefined();

    expect(logger.warnings).toContain("server_conversion_rejected");
  });

  it("routes GA4 to the validation endpoint in debug mode", async () => {
    const urls: string[] = [];
    const fetchFn = jest.fn(async (url: string) => {
      urls.push(url);
      return okResponse();
    });

    await createServerConversionReporter({ ...CONFIG, debug: true }, createLogger(), fetchFn).reportPurchase(
      createSession()
    );

    expect(urls.some((url) => url.includes("/debug/mp/collect"))).toBe(true);
  });
});

describe("reportServerConversion", () => {
  it("is a no-op when conversion reporting is not configured at all", async () => {
    await expect(
      reportServerConversion("purchase", createSession(), undefined, createLogger())
    ).resolves.toBeUndefined();
  });
});

describe("PostHog booking_confirmed_server", () => {
  const POSTHOG_CONFIG: ServerConversionConfig = {
    posthogProjectApiKey: "phc_test_key",
    clientId: "kalawala",
  };

  function capturePosthog() {
    const calls: Array<{ url: string; body: any }> = [];
    const fetchFn = jest.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(init.body as string) });
      return okResponse();
    });
    return { calls, fetchFn };
  }

  it("posts one capture with the booking properties and a deterministic id", async () => {
    const { calls, fetchFn } = capturePosthog();

    await createServerConversionReporter(POSTHOG_CONFIG, createLogger(), fetchFn).reportBookingConfirmed(
      createSession({ confirmedAt: "2099-06-02T12:00:00.000Z" })
    );

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${DEFAULT_POSTHOG_HOST}/i/v0/e/`);
    const body = calls[0].body;
    expect(body).toMatchObject({
      api_key: "phc_test_key",
      event: "booking_confirmed_server",
      distinct_id: "server:KWL-ABCD2345",
      timestamp: "2099-06-02T12:00:00.000Z",
    });
    expect(body.uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(body.properties).toMatchObject({
      $insert_id: body.uuid,
      $process_person_profile: false,
      reservation_public_id: "KWL-ABCD2345",
      client_id: "kalawala",
      property_id: "prop-1",
      payment_type: "manual_deposit",
      value_cents: 51_000,
      currency: "USD",
      language: "en",
      nights: 4,
      ga_client_id: "123.456",
    });
  });

  it("sends the same uuid on every report of the same booking so PostHog dedupes", async () => {
    const { calls, fetchFn } = capturePosthog();
    const reporter = createServerConversionReporter(POSTHOG_CONFIG, createLogger(), fetchFn);
    const session = createSession({ confirmedAt: "2099-06-02T12:00:00.000Z" });

    await reporter.reportBookingConfirmed(session);
    await reporter.reportBookingConfirmed(session);

    expect(calls[0].body.uuid).toBe(calls[1].body.uuid);
    expect(calls[0].body.uuid).toBe(deterministicUuid("kalawala:booking_confirmed_server:KWL-ABCD2345"));
  });

  it("never sends guest PII", async () => {
    const { calls, fetchFn } = capturePosthog();

    await createServerConversionReporter(POSTHOG_CONFIG, createLogger(), fetchFn).reportBookingConfirmed(
      createSession()
    );

    const raw = JSON.stringify(calls[0].body);
    expect(raw).not.toMatch(/Ada|Lovelace|example\.com|8463/i);
  });

  it("is not gated on marketing consent, but drops the GA client id without it", async () => {
    const { calls, fetchFn } = capturePosthog();

    await createServerConversionReporter(POSTHOG_CONFIG, createLogger(), fetchFn).reportBookingConfirmed(
      createSession({ marketingConsent: false })
    );

    expect(calls).toHaveLength(1);
    expect(calls[0].body.properties.ga_client_id).toBeUndefined();
  });

  it("makes no call when no PostHog key is configured", async () => {
    const fetchFn = jest.fn(async () => okResponse());

    await createServerConversionReporter({ clientId: "kalawala" }, createLogger(), fetchFn).reportBookingConfirmed(
      createSession()
    );

    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("honours a custom host", async () => {
    const { calls, fetchFn } = capturePosthog();

    await createServerConversionReporter(
      { ...POSTHOG_CONFIG, posthogHost: "https://eu.i.posthog.com/" },
      createLogger(),
      fetchFn
    ).reportBookingConfirmed(createSession());

    expect(calls[0].url).toBe("https://eu.i.posthog.com/i/v0/e/");
  });

  it("never throws when PostHog is down, and logs instead", async () => {
    const logger = createLogger();
    const fetchFn = jest.fn(async () => {
      throw new Error("network down");
    });

    await expect(
      createServerConversionReporter(POSTHOG_CONFIG, logger, fetchFn).reportBookingConfirmed(createSession())
    ).resolves.toBeUndefined();

    expect(logger.warnings).toContain("server_conversion_failed");
  });

  it("logs but does not throw when PostHog returns a non-2xx", async () => {
    const logger = createLogger();
    const fetchFn = jest.fn(async () => ({ ok: false, status: 401 }) as Response);

    await expect(
      createServerConversionReporter(POSTHOG_CONFIG, logger, fetchFn).reportBookingConfirmed(createSession())
    ).resolves.toBeUndefined();

    expect(logger.warnings).toContain("server_conversion_rejected");
  });

  it("gives up after the timeout instead of holding the confirmation", async () => {
    jest.useFakeTimers();
    try {
      const logger = createLogger();
      const fetchFn = jest.fn(
        (_url: string, init: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          })
      );

      const pending = createServerConversionReporter(
        { ...POSTHOG_CONFIG, posthogTimeoutMs: 500 },
        logger,
        fetchFn
      ).reportBookingConfirmed(createSession());
      jest.advanceTimersByTime(500);

      await expect(pending).resolves.toBeUndefined();
      expect(logger.warnings).toContain("server_conversion_failed");
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("reportServerConversion purchase → PostHog", () => {
  const originalFetch = global.fetch;
  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("sends booking_confirmed_server alongside purchase, even without marketing consent", async () => {
    const urls: string[] = [];
    global.fetch = jest.fn(async (url: string | URL) => {
      urls.push(url.toString());
      return okResponse();
    }) as unknown as typeof fetch;

    await reportServerConversion(
      "purchase",
      createSession({ marketingConsent: false }),
      { ...CONFIG, posthogProjectApiKey: "phc_test_key" },
      createLogger()
    );

    // GA4 and Meta are consent-gated and stay silent; PostHog still fires once.
    expect(urls).toEqual([`${DEFAULT_POSTHOG_HOST}/i/v0/e/`]);
  });

  it("does not send booking_confirmed_server for upper-funnel events", async () => {
    const urls: string[] = [];
    global.fetch = jest.fn(async (url: string | URL) => {
      urls.push(url.toString());
      return okResponse();
    }) as unknown as typeof fetch;

    await reportServerConversion("begin_checkout", createSession(), { posthogProjectApiKey: "phc_test_key" }, createLogger());

    expect(urls).toEqual([]);
  });
});

describe("reportServerConversion secrets from Secrets Manager", () => {
  const originalFetch = global.fetch;
  const PUBLIC_IDS: ServerConversionConfig = { ga4MeasurementId: "G-TEST123", metaPixelId: "1167925005402403" };
  let urls: string[];
  beforeEach(() => {
    urls = [];
    global.fetch = jest.fn(async (url: string | URL) => {
      urls.push(url.toString());
      return okResponse();
    }) as unknown as typeof fetch;
  });
  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("stays silent with only the public IDs (the prod bug this guards)", async () => {
    await reportServerConversion("purchase", createSession(), PUBLIC_IDS, createLogger());
    expect(urls).toEqual([]);
  });

  it("reports to GA4 and Meta once resolveSecrets supplies the secret and token", async () => {
    const resolveSecrets = jest.fn(async () => ({ ga4ApiSecret: "ga4-secret", metaCapiAccessToken: "meta-token" }));
    await reportServerConversion("purchase", createSession(), { ...PUBLIC_IDS, resolveSecrets }, createLogger());

    expect(resolveSecrets).toHaveBeenCalledTimes(1);
    expect(urls.some((url) => url.includes("google-analytics.com/mp/collect") && url.includes("api_secret=ga4-secret"))).toBe(true);
    expect(urls.some((url) => url.includes("graph.facebook.com") && url.includes("access_token=meta-token"))).toBe(true);
  });

  it("keeps values set on the config over resolved ones", async () => {
    const resolveSecrets = jest.fn(async () => ({ ga4ApiSecret: "from-sm", metaCapiAccessToken: "from-sm" }));
    await reportServerConversion("purchase", createSession(), { ...CONFIG, resolveSecrets }, createLogger());

    expect(resolveSecrets).not.toHaveBeenCalled();
    expect(urls.some((url) => url.includes("api_secret=ga4-secret"))).toBe(true);
  });

  it("logs and still sends PostHog when the secret lookup fails", async () => {
    const logger = createLogger();
    const resolveSecrets = jest.fn(async () => {
      throw new Error("AccessDenied");
    });
    await reportServerConversion(
      "purchase",
      createSession(),
      { ...PUBLIC_IDS, posthogProjectApiKey: "phc_test_key", resolveSecrets },
      logger
    );

    expect(logger.warnings).toContain("server_conversion_secrets_unavailable");
    expect(urls).toEqual([`${DEFAULT_POSTHOG_HOST}/i/v0/e/`]);
  });
});

describe("Meta request context", () => {
  const originalFetch = global.fetch;
  afterEach(() => {
    global.fetch = originalFetch;
  });

  const STORED = {
    eventSourceUrl: "https://www.reservaskalawala.com/en/book/",
    clientIpAddress: "203.0.113.5",
    userAgent: "Guest Browser",
  };

  async function metaEvent(
    event: "search" | "begin_checkout" | "add_payment_info" | "purchase",
    session: BookingSessionRecord,
    context?: Parameters<typeof reportServerConversion>[4]
  ): Promise<any> {
    const fetchFn = jest.fn(async (_url: string, _init: RequestInit) => okResponse());
    global.fetch = fetchFn as unknown as typeof fetch;
    await reportServerConversion(event, session, { ...CONFIG, ga4ApiSecret: undefined }, createLogger(), context);
    return JSON.parse(fetchFn.mock.calls[0][1].body as string).data[0];
  }

  it.each(["begin_checkout", "add_payment_info", "purchase"] as const)(
    "sends the stored checkout context with %s",
    async (name) => {
      const event = await metaEvent(name, createSession({ conversionContext: STORED }));
      expect(event.event_source_url).toBe(STORED.eventSourceUrl);
      expect(event.user_data.client_ip_address).toBe(STORED.clientIpAddress);
      expect(event.user_data.client_user_agent).toBe(STORED.userAgent);
    }
  );

  it("sends the live request context with search", async () => {
    const event = await metaEvent("search", createSession(), STORED);
    expect(event.event_source_url).toBe(STORED.eventSourceUrl);
    expect(event.user_data.client_ip_address).toBe(STORED.clientIpAddress);
    expect(event.user_data.client_user_agent).toBe(STORED.userAgent);
  });

  const ALLOWED = ["https://www.reservaskalawala.com"];

  it("keeps the page path but drops the query string", () => {
    expect(
      conversionContextFromRequest(
        {
          headers: { referer: "https://www.reservaskalawala.com/en/book/?email=a@b.c#x", origin: ALLOWED[0] },
          clientIp: "203.0.113.5",
          userAgent: "Guest Browser",
        },
        ALLOWED
      )
    ).toEqual(STORED);
  });

  it("falls back to Origin, and ignores sites that are not the client's", () => {
    expect(conversionContextFromRequest({ headers: { origin: ALLOWED[0] } }, ALLOWED)).toEqual({
      eventSourceUrl: "https://www.reservaskalawala.com/",
    });
    expect(
      conversionContextFromRequest({ headers: { referer: "https://evil.test/x", origin: "null" } }, ALLOWED)
    ).toEqual({});
  });
});
