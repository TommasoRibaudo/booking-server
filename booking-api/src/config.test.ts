import { loadConfig } from "./config";

// ─── Race-condition regression: stale idempotency-lock window (R5) ────────────

describe("loadConfig — idempotency lock window validation (R5)", () => {
  it("accepts the defaults", () => {
    expect(() => loadConfig({} as NodeJS.ProcessEnv)).not.toThrow();
  });

  it("throws when the stale-lock window is shorter than the worst-case Smoobu round-trip", () => {
    // 5s lock vs. default 8s timeout × (3 retries + 1) × 2 + margin → misconfigured.
    expect(() =>
      loadConfig({ BOOKING_API_STALE_IDEMPOTENCY_LOCK_SECONDS: "5" } as NodeJS.ProcessEnv)
    ).toThrow(/STALE_IDEMPOTENCY_LOCK/);
  });

  it("accepts a small stale-lock window when Smoobu timeouts are correspondingly small", () => {
    expect(() =>
      loadConfig({
        BOOKING_API_STALE_IDEMPOTENCY_LOCK_SECONDS: "30",
        SMOOBU_TIMEOUT_MS: "1000",
        SMOOBU_MAX_RETRIES: "0",
      } as NodeJS.ProcessEnv)
    ).not.toThrow();
  });
});

describe("loadConfig — server-side PostHog capture", () => {
  it("leaves PostHog off when POSTHOG_PROJECT_API_KEY is unset", () => {
    const config = loadConfig({ POSTHOG_HOST: "https://eu.i.posthog.com" });
    expect(config.serverConversions?.posthogProjectApiKey).toBeUndefined();
    expect(config.serverConversions?.posthogHost).toBeUndefined();
  });

  it("reads the key, defaults the host to US cloud and tags the default client", () => {
    const config = loadConfig({ POSTHOG_PROJECT_API_KEY: " phc_abc " });
    expect(config.serverConversions).toMatchObject({
      posthogProjectApiKey: "phc_abc",
      posthogHost: "https://us.i.posthog.com",
      clientId: "kalawala",
    });
  });

  it("accepts an https host override and ignores a plaintext one", () => {
    expect(
      loadConfig({ POSTHOG_PROJECT_API_KEY: "phc_abc", POSTHOG_HOST: "https://eu.i.posthog.com/" }).serverConversions
        ?.posthogHost
    ).toBe("https://eu.i.posthog.com");
    expect(
      loadConfig({ POSTHOG_PROJECT_API_KEY: "phc_abc", POSTHOG_HOST: "http://evil.example" }).serverConversions
        ?.posthogHost
    ).toBe("https://us.i.posthog.com");
  });
});

describe("loadConfig server conversion secrets", () => {
  it("wires resolveSecrets so the GA4 secret and CAPI token reach the reporter", () => {
    const config = loadConfig({ GA4_MEASUREMENT_ID: "G-TEST123" });
    expect(typeof config.serverConversions?.resolveSecrets).toBe("function");
  });
});
