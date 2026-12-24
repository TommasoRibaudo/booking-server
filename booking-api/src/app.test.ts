import { createBookingApiHandler } from "./app";
import { InMemoryBookingSessionRepository } from "./bookingSessions";
import { InMemoryHoldRepository } from "./holds";
import { InMemoryPaymentRepository } from "./payments";
import { InMemoryWebhookEventRepository } from "./paypalWebhooks";
import { MissingSecretProvider } from "./secrets";
import { BookingApiConfig, LambdaHttpRequest } from "./types";

const config: BookingApiConfig = {
  allowedOrigins: ["https://kalawala.test"],
  maxBodyBytes: 64 * 1024,
  secrets: new MissingSecretProvider(),
  smoobu: {
    baseUrl: "https://login.smoobu.com",
    timeoutMs: 8_000,
    maxRetries: 3,
    baseBackoffMs: 250,
    maxBackoffMs: 2_000,
    maxRateLimitDelayMs: 60_000,
    holdChannelId: 11,
  },
  paypal: {
    baseUrl: "https://api-m.sandbox.paypal.com",
    timeoutMs: 10_000,
    orderReturnUrl: "",
    orderCancelUrl: "",
  },
  bookingSessions: new InMemoryBookingSessionRepository(),
  holds: new InMemoryHoldRepository(),
  payments: new InMemoryPaymentRepository(),
  webhookEvents: new InMemoryWebhookEventRepository(),
  hold: {
    defaultTtlMinutes: 60,
    idempotencyTtlMinutes: 1440,
    staleIdempotencyLockSeconds: 120,
  },
  abuseProtection: {
    enabled: true,
    captchaChallengesEnabled: true,
    maxTrackedBuckets: 100,
  },
  email: {
    fromAddress: "test@kalawala.com",
    region: "us-east-1",
    disabled: true,
  },
  observability: {
    serviceName: "booking-api",
    environment: "test",
    logLevel: "silent",
    metricsEnabled: false,
  },
};

const validHoldBody = {
  quoteId: "qt_valid",
  bookingSessionId: "b8a1f2e7-86d3-4c30-8f6a-8046a5f9a111",
  propertyId: "a1b2c3d4-1234-4abc-89ab-000000000001",
  paymentMethod: "paypal",
  guest: {
    firstName: "Jane",
    lastName: "Doe",
    email: "jane@example.com", phone: "+50688888888",
  },
  portalPassword: "correct-horse-battery",
  termsAccepted: true,
};

function makePostEvent(body: unknown, idempotencyKey: string): LambdaHttpRequest {
  return {
    version: "2.0",
    rawPath: "/api/holds",
    headers: {
      "content-type": "application/json",
      "idempotency-key": idempotencyKey,
      "user-agent": "Jest Browser",
      "x-kalawala-device-id": "device-abc-123",
    },
    body: JSON.stringify(body),
    requestContext: {
      http: {
        method: "POST",
        path: "/api/holds",
        sourceIp: "203.0.113.10",
        userAgent: "Jest Browser",
      },
    },
  };
}

test("booking handler: hold route triggers CAPTCHA before repeated create attempts reach handler", async () => {
  const handler = createBookingApiHandler(config);

  const first = await handler(makePostEvent(validHoldBody, "idem-key-00000001"));
  const second = await handler(makePostEvent(validHoldBody, "idem-key-00000002"));
  const third = await handler(makePostEvent(validHoldBody, "idem-key-00000003"));

  expect(first.statusCode).toBe(404);
  expect(second.statusCode).toBe(404);
  expect(third.statusCode).toBe(403);
  expect(third.headers["X-Captcha-Required"]).toBe("true");
  expect(JSON.parse(third.body).error.code).toBe("captcha_required");
});

test("booking handler: a malformed percent-escape in the path is a 400, not a 500", async () => {
  const handler = createBookingApiHandler({ ...config, abuseProtection: { ...config.abuseProtection, enabled: false } });

  const response = await handler({
    rawPath: "/api/calendar/%E0%A4%A",
    queryStringParameters: { month: "2027-01" },
    requestContext: { http: { method: "GET", path: "/api/calendar/%E0%A4%A", sourceIp: "203.0.113.7" } },
    headers: {},
  });

  expect(response.statusCode).toBe(400);
  expect(JSON.parse(response.body).error.code).toBe("invalid_path");
});

test("booking handler: the staff deposit-review token never reaches the request log", async () => {
  const lines: string[] = [];
  const write = jest.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    lines.push(String(chunk));
    return true;
  });
  const log = jest.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  });
  const info = jest.spyOn(console, "info").mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  });
  const warn = jest.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  });
  const error = jest.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  });

  try {
    const handler = createBookingApiHandler({
      ...config,
      observability: { ...config.observability, logLevel: "debug" },
    });
    const token = `${"a".repeat(30)}.${"b".repeat(60)}.${"c".repeat(43)}`;

    await handler({
      rawPath: `/api/staff/deposit-review/${token}`,
      requestContext: { http: { method: "GET", path: `/api/staff/deposit-review/${token}`, sourceIp: "203.0.113.8" } },
      headers: {},
    });
  } finally {
    [write, log, info, warn, error].forEach((spy) => spy.mockRestore());
  }

  const logged = lines.join("\n");
  expect(logged).toContain("/api/staff/deposit-review/[REDACTED]");
  expect(logged).not.toContain("b".repeat(60));
});
