/**
 * Per-client config, secrets, tokens and reservation ids (Phase 2, PR 5).
 *
 * Two kinds of check:
 * - Kalawala is untouched: same config object, same secrets, same token bytes,
 *   same KWL- ids.
 * - A second client gets only its own values. Each test names a Kalawala value
 *   and asserts it does not reach the other client.
 */

import { createHmac } from "crypto";
import { RdsBookingSessionRepository } from "./bookingSessions";
import { configForClient } from "./clientConfig";
import { defaultClient, reservationPrefixFor } from "./clients";
import { kalawalaClient } from "./clients/kalawala";
import type { ClientConfig } from "./clients/types";
import { ClientSecretProvider, StaticClientSecretEntry, validateClientSecrets } from "./clientSecrets";
import { loadConfig } from "./config";
import { issuePortalSessionToken, verifyPortalSessionToken } from "./portalSessions";
import { StaticSecretProvider } from "./secrets";
import { issueSignedToken, verifySignedToken } from "./signedTokens";
import type { BookingApiConfig, BookingProviderSecrets } from "./types";

const KALAWALA_SECRETS: BookingProviderSecrets = {
  smoobuApiKey: "kalawala-smoobu-api-key",
  smoobuApiSecret: "kalawala-smoobu-api-secret",
  smoobuWebhookSecret: "kalawala-smoobu-webhook-secret",
  paypalClientId: "kalawala-paypal-client-id",
  paypalClientSecret: "kalawala-paypal-client-secret",
  paypalWebhookId: "kalawala-paypal-webhook-id",
  bookingEncryptionKeyBase64: Buffer.alloc(32, 7).toString("base64"),
  portalSessionSecret: "kalawala-portal-session-secret",
  rdsConnectionString: "postgres://booking:pw@db.example.com:5432/booking",
  captchaSecretKey: "kalawala-captcha-secret-key",
  ga4ApiSecret: "kalawala-ga4-api-secret",
  metaCapiAccessToken: "kalawala-meta-capi-token",
};

const ACME_OWN = {
  smoobuApiKey: "acme-smoobu-api-key-0000",
  smoobuApiSecret: "acme-smoobu-api-secret-00",
  smoobuWebhookSecret: "acme-smoobu-webhook-secret",
  paypalClientId: "acme-paypal-client-id-000",
  paypalClientSecret: "acme-paypal-client-secret",
  paypalWebhookId: "acme-paypal-webhook-id-00",
  portalSessionSecret: "acme-portal-session-secret",
};

const acmeClient: ClientConfig = {
  ...kalawalaClient,
  id: "acme",
  name: "Acme Stays",
  reservationPrefix: "ACM",
  tokens: { portalType: "ACM-portal", signedType: "ACM-signed", signedKeyLabel: "acm-signed-token-v1" },
  settings: {
    allowedOrigins: ["https://acme.example"],
    smoobu: { customerId: 4242, holdChannelId: 13 },
    paypalBaseUrl: "https://api-m.sandbox.paypal.com",
    email: { fromAddress: "bookings@acme.example" },
  },
};

function kalawalaBase(): BookingApiConfig {
  return loadConfig({
    NODE_ENV: "test",
    BOOKING_API_SECRETS_JSON: JSON.stringify(KALAWALA_SECRETS),
    BOOKING_API_ALLOWED_ORIGINS: "https://www.reservaskalawala.com",
    BOOKING_PAGE_BASE_URL: "https://www.reservaskalawala.com",
    PAYPAL_ORDER_RETURN_URL: "https://www.reservaskalawala.com/en/book/return",
    PAYPAL_ORDER_CANCEL_URL: "https://www.reservaskalawala.com/en/book",
    SMOOBU_CUSTOMER_ID: "1111",
    SMOOBU_HOLD_CHANNEL_ID: "11",
    SES_FROM_ADDRESS: "reservations@kalawala.com",
    STAFF_NOTIFICATION_EMAIL: "staff@kalawala.com",
    CONTACT_EMAIL: "hola@kalawala.com",
    CONTACT_WHATSAPP_URL: "https://wa.me/50600000000",
    CAPTCHA_PROVIDER: "hcaptcha",
    CAPTCHA_SECRET_KEY: "kalawala-env-captcha-secret",
    GA4_MEASUREMENT_ID: "G-KALAWALA",
    META_PIXEL_ID: "1234567890",
  } as NodeJS.ProcessEnv);
}

function acmeConfig(base = kalawalaBase(), own: Record<string, unknown> = ACME_OWN): BookingApiConfig {
  return configForClient(base, acmeClient, { secretEntry: new StaticClientSecretEntry(own) });
}

describe("configForClient: Kalawala", () => {
  it("returns the server config itself, so nothing about Kalawala can change", () => {
    const base = kalawalaBase();
    expect(configForClient(base, kalawalaClient)).toBe(base);
    expect(configForClient(base, defaultClient)).toBe(base);
  });

  it("keeps reading Kalawala's secret entry exactly as before", async () => {
    const base = kalawalaBase();
    expect(await configForClient(base, kalawalaClient).secrets.getSecrets()).toEqual(KALAWALA_SECRETS);
  });
});

describe("configForClient: another client", () => {
  it("uses the client's own origins, Smoobu account, PayPal endpoint and sender", () => {
    const config = acmeConfig();
    expect(config.client).toBe(acmeClient);
    expect(config.allowedOrigins).toEqual(["https://acme.example"]);
    expect(config.smoobu.customerId).toBe(4242);
    expect(config.smoobu.holdChannelId).toBe(13);
    expect(config.paypal.baseUrl).toBe("https://api-m.sandbox.paypal.com");
    expect(config.email.fromAddress).toBe("bookings@acme.example");
  });

  it("inherits nothing business-specific from Kalawala", () => {
    const base = kalawalaBase();
    const config = acmeConfig(base);
    // Values Kalawala has that Acme doesn't set.
    expect(config.email.staffNotificationEmail).toBeUndefined();
    expect(config.email.contactEmail).toBeUndefined();
    expect(config.email.contactWhatsAppUrl).toBeUndefined();
    expect(config.bookingPageBaseUrl).toBe("");
    expect(config.paypal.orderReturnUrl).toBe("");
    expect(config.paypal.orderCancelUrl).toBe("");
    expect(config.serverConversions).toBeUndefined();
    expect(config.abuseProtection.captchaVerifier?.secretKey).toBeUndefined();
    expect(config.abuseProtection.captchaVerifier?.provider).toBe("hcaptcha");
    // Base sanity: Kalawala does have them.
    expect(base.email.staffNotificationEmail).toBe("staff@kalawala.com");
    expect(base.paypal.orderReturnUrl).toBe("https://www.reservaskalawala.com/en/book/return");
    expect(base.serverConversions?.ga4MeasurementId).toBe("G-KALAWALA");
    expect(base.abuseProtection.captchaVerifier?.secretKey).toBe("kalawala-env-captcha-secret");
  });

  it("builds payment return URLs from the client's own booking page", () => {
    const withSite: ClientConfig = {
      ...acmeClient,
      id: "acme-site",
      settings: { ...acmeClient.settings!, bookingPageBaseUrl: "https://www.acme.example/" },
    };
    const config = configForClient(kalawalaBase(), withSite, { secretEntry: new StaticClientSecretEntry(ACME_OWN) });
    expect(config.paypal.orderReturnUrl).toBe("https://www.acme.example/en/book/return");
    expect(config.paypal.orderCancelUrl).toBe("https://www.acme.example/en/book");
  });

  it("drops Kalawala's repositories so they are rebuilt for the client", () => {
    const base = kalawalaBase();
    base.bookingSessions = new RdsBookingSessionRepository({ query: jest.fn() });
    const config = acmeConfig(base);
    expect(config.bookingSessions).toBeUndefined();
    expect(base.bookingSessions).toBeDefined();
  });

  it("leaves the server config untouched", async () => {
    const base = kalawalaBase();
    const before = { ...base, abuseProtection: { ...base.abuseProtection }, email: { ...base.email } };
    acmeConfig(base);
    expect(base).toEqual(before);
    expect(await base.secrets.getSecrets()).toEqual(KALAWALA_SECRETS);
  });

  it("returns the same derived config each time, so per-config caches are reused", () => {
    const base = { ...kalawalaBase(), clientSecretsIdPrefix: "booking-server/test/client/" };
    expect(configForClient(base, acmeClient)).toBe(configForClient(base, acmeClient));
  });

  it("refuses a client without settings", () => {
    const { settings: _settings, ...noSettings } = acmeClient;
    expect(() => configForClient(kalawalaBase(), noSettings)).toThrow(/no settings/);
  });

  it("fails closed with a 503 when no client secret entry is configured", async () => {
    const config = configForClient(kalawalaBase(), acmeClient);
    await expect(config.secrets.getSecrets()).rejects.toMatchObject({ statusCode: 503, code: "secrets_not_configured" });
  });
});

describe("client secrets", () => {
  it("takes credentials from the client's entry and only the database and encryption key from the server", async () => {
    const secrets = await acmeConfig().secrets.getSecrets();
    expect(secrets).toEqual({
      ...ACME_OWN,
      rdsConnectionString: KALAWALA_SECRETS.rdsConnectionString,
      bookingEncryptionKeyBase64: KALAWALA_SECRETS.bookingEncryptionKeyBase64,
    });
    // Kalawala's optional CAPTCHA, GA4 and Meta secrets are not inherited.
    expect(secrets.captchaSecretKey).toBeUndefined();
    expect(secrets.ga4ApiSecret).toBeUndefined();
    expect(secrets.metaCapiAccessToken).toBeUndefined();
  });

  it("keeps the client's own optional secrets", async () => {
    const secrets = await acmeConfig(undefined, { ...ACME_OWN, captchaSecretKey: "acme-captcha-secret-key" }).secrets.getSecrets();
    expect(secrets.captchaSecretKey).toBe("acme-captcha-secret-key");
  });

  it("rejects a client entry that reuses Kalawala's portal secret", async () => {
    const config = acmeConfig(undefined, { ...ACME_OWN, portalSessionSecret: KALAWALA_SECRETS.portalSessionSecret });
    await expect(config.secrets.getSecrets()).rejects.toMatchObject({
      statusCode: 503,
      fieldErrors: { portalSessionSecret: ["must_differ_from_default_client"] },
    });
  });

  it("rejects a client entry that is missing a credential or carries server-wide values", () => {
    const { paypalWebhookId: _missing, ...incomplete } = ACME_OWN;
    expect(() => validateClientSecrets(incomplete)).toThrow(/invalid/);
    expect(() => validateClientSecrets({ ...ACME_OWN, rdsConnectionString: KALAWALA_SECRETS.rdsConnectionString })).toThrow(
      /invalid/
    );
  });

  it("lets a client that isn't on PayPal leave the PayPal credentials out", () => {
    const { paypalClientId: _id, paypalClientSecret: _secret, paypalWebhookId: _webhook, ...withoutPayPal } = ACME_OWN;
    const secrets = validateClientSecrets(withoutPayPal, "test", { paypal: false });
    expect(secrets).toMatchObject({ paypalClientId: "", paypalClientSecret: "", paypalWebhookId: "" });
    expect(secrets.smoobuApiKey).toBe(ACME_OWN.smoobuApiKey);
    // A PayPal client still needs them.
    expect(() => validateClientSecrets(withoutPayPal)).toThrow(/invalid/);
  });

  it("refuses PayPal credentials from a client that isn't on PayPal", () => {
    expect(() => validateClientSecrets(ACME_OWN, "test", { paypal: false })).toThrow(/invalid/);
  });

  it("does not change the server provider's result", async () => {
    const server = new StaticSecretProvider(KALAWALA_SECRETS);
    await new ClientSecretProvider(server, new StaticClientSecretEntry(ACME_OWN)).getSecrets();
    expect(await server.getSecrets()).toEqual(KALAWALA_SECRETS);
  });
});

describe("tokens", () => {
  const NOW = 1_800_000_000;
  const b64url = (s: string) => Buffer.from(s).toString("base64url");

  it("Kalawala portal tokens are byte-identical to before (KWL-portal, HMAC with the portal secret)", () => {
    const secret = KALAWALA_SECRETS.portalSessionSecret;
    const header = b64url('{"alg":"HS256","typ":"KWL-portal"}');
    const payload = b64url(JSON.stringify({ sub: "KWL-ABCDEFGH", iat: NOW, exp: NOW + 86400 }));
    const signature = createHmac("sha256", secret).update(`${header}.${payload}`).digest("base64url");
    expect(issuePortalSessionToken("KWL-ABCDEFGH", secret, NOW)).toBe(`${header}.${payload}.${signature}`);
  });

  it("Kalawala signed tokens keep the KWL-signed header and kwl-signed-token-v1 key", () => {
    const secret = KALAWALA_SECRETS.portalSessionSecret;
    const token = issueSignedToken(
      { bookingSessionId: "s1", reservationPublicId: "KWL-ABCDEFGH", purpose: "deposit_access", ttlSeconds: 60 },
      secret,
      NOW
    );
    const [header, payload, signature] = token.split(".");
    expect(header).toBe(b64url('{"alg":"HS256","typ":"KWL-signed"}'));
    const key = createHmac("sha256", secret).update("kwl-signed-token-v1").digest("base64url");
    expect(signature).toBe(createHmac("sha256", key).update(`${header}.${payload}`).digest("base64url"));
  });

  it("a portal token from one client is rejected by the other, even with the same secret", () => {
    const secret = "shared-secret-for-this-test-only";
    const acmeToken = issuePortalSessionToken("ACM-ABCDEFGH", secret, NOW, acmeClient.tokens);
    expect(verifyPortalSessionToken(acmeToken, secret, NOW, acmeClient.tokens).sub).toBe("ACM-ABCDEFGH");
    expect(() => verifyPortalSessionToken(acmeToken, secret, NOW)).toThrow();
    const kalawalaToken = issuePortalSessionToken("KWL-ABCDEFGH", secret, NOW);
    expect(() => verifyPortalSessionToken(kalawalaToken, secret, NOW, acmeClient.tokens)).toThrow();
  });

  it("a signed token from one client is rejected by the other, even with the same secret", () => {
    const secret = "shared-secret-for-this-test-only";
    const input = { bookingSessionId: "s1", reservationPublicId: "r1", purpose: "deposit_confirm" as const, ttlSeconds: 60 };
    const acmeToken = issueSignedToken(input, secret, NOW, acmeClient.tokens);
    expect(verifySignedToken(acmeToken, secret, ["deposit_confirm"], NOW, acmeClient.tokens).sub).toBe("s1");
    expect(() => verifySignedToken(acmeToken, secret, ["deposit_confirm"], NOW)).toThrow();
    const kalawalaToken = issueSignedToken(input, secret, NOW);
    expect(() => verifySignedToken(kalawalaToken, secret, ["deposit_confirm"], NOW, acmeClient.tokens)).toThrow();
  });
});

describe("reservation ids", () => {
  it("Kalawala keeps KWL-", async () => {
    expect(reservationPrefixFor("kalawala")).toBe("KWL");
    const query = jest.fn().mockResolvedValue({ rows: [] });
    await new RdsBookingSessionRepository({ query }).createQuotedSession({
      arrivalDate: "2031-01-01",
      departureDate: "2031-01-02",
      guests: 1,
      language: "en",
    }).catch(() => undefined);
    expect(query.mock.calls[0][1][1]).toMatch(/^KWL-[A-Z2-9]{8}$/);
  });

  it("an unregistered client never mints a KWL- id", () => {
    expect(reservationPrefixFor("acme")).toBe("ACM");
  });
});

describe("per-client hold lifetimes and CAPTCHA provider", () => {
  function configWith(settings: Partial<NonNullable<ClientConfig["settings"]>>, base = kalawalaBase()): BookingApiConfig {
    const client: ClientConfig = { ...acmeClient, settings: { ...acmeClient.settings!, ...settings } };
    return configForClient(base, client, { secretEntry: new StaticClientSecretEntry(ACME_OWN) });
  }

  it("uses the server's values when the client sets none", () => {
    const base = kalawalaBase();
    const config = acmeConfig(base);
    expect(config.hold).toEqual(base.hold);
    expect(config.deposit).toEqual(base.deposit);
    expect(config.abuseProtection.captchaVerifier?.provider).toBe(base.abuseProtection.captchaVerifier?.provider);
  });

  it("uses the client's own hold lifetimes, leaving Kalawala's alone", () => {
    const base = kalawalaBase();
    const before = { hold: { ...base.hold }, deposit: { ...base.deposit! } };
    const config = configWith({ holds: { cardHoldTtlMinutes: 25, depositHoldTtlHours: 12 } }, base);
    expect(config.hold).toEqual({ ...base.hold, defaultTtlMinutes: 25 });
    expect(config.deposit).toEqual({ ...base.deposit, holdTtlHours: 12 });
    expect({ hold: base.hold, deposit: base.deposit }).toEqual(before);
  });

  it("sets only the hold lifetime the client names", () => {
    const base = kalawalaBase();
    const config = configWith({ holds: { depositHoldTtlHours: 12 } }, base);
    expect(config.hold.defaultTtlMinutes).toBe(base.hold.defaultTtlMinutes);
    expect(config.deposit?.holdTtlHours).toBe(12);
  });

  it.each([0, -5, 1.5, Number.NaN])("refuses a hold lifetime of %p", (value) => {
    expect(() => configWith({ holds: { cardHoldTtlMinutes: value } })).toThrow(/whole number above zero/);
  });

  it("uses the client's CAPTCHA provider, never Kalawala's key", () => {
    const base = kalawalaBase();
    const config = configWith({ captchaProvider: "recaptcha" }, base);
    expect(config.abuseProtection.captchaVerifier).toEqual({ provider: "recaptcha" });
    expect(base.abuseProtection.captchaVerifier).toMatchObject({ provider: "hcaptcha", secretKey: "kalawala-env-captcha-secret" });
  });

  it("drops a verify URL meant for another provider", () => {
    const base = kalawalaBase();
    base.abuseProtection.captchaVerifier = { provider: "hcaptcha", verifyUrl: "https://captcha.test/verify" };
    expect(configWith({ captchaProvider: "recaptcha" }, base).abuseProtection.captchaVerifier).toEqual({ provider: "recaptcha" });
    expect(configWith({ captchaProvider: "hcaptcha" }, base).abuseProtection.captchaVerifier).toEqual({
      provider: "hcaptcha",
      verifyUrl: "https://captcha.test/verify",
    });
  });
});
