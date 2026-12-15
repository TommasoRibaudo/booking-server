/**
 * Jaco Vacation's client config, checked against what its website expects
 * (jaco-vacation-web handoff, 2026-12-12).
 */

import { BOOKING_LANGUAGES } from "../../bookingSessions";
import { enabledClients } from "../../clientConfig";
import { isValidSlugForClient } from "../../slugRules";
import { cardPaymentProviderFor, getClient, paymentProviderFor } from "..";
import { kalawalaClient } from "../kalawala";
import { jacoClient } from ".";
import { jacoHomePlan, jacoThumbnailUrl } from "./properties";

/** Every string an email can show, functions called with a sample value. */
function allText(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (typeof value === "function") return [String((value as (arg: string) => unknown)("X"))];
  if (value && typeof value === "object") return Object.values(value).flatMap(allText);
  return [];
}

describe("Jaco client", () => {
  it("is registered but serves nothing until enabled", () => {
    expect(getClient("jaco")).toBe(jacoClient);
    expect(enabledClients({})).toEqual([]);
    expect(enabledClients({ enabledClientIds: ["jaco"] })).toEqual([jacoClient]);
  });

  it("takes cards through Tilopay, not PayPal", () => {
    expect(paymentProviderFor(jacoClient)).toBe("tilopay");
    expect(paymentProviderFor(kalawalaClient)).toBe("paypal");
  });

  it("books by bank deposit only until Tilopay is switched on", () => {
    expect(jacoClient.payments).toEqual({ provider: "tilopay", cardEnabled: false });
    expect(cardPaymentProviderFor(jacoClient)).toBeNull();
    expect(cardPaymentProviderFor(kalawalaClient)).toBe("paypal");
  });

  it("checks the reCAPTCHA v3 tokens the site sends", () => {
    expect(jacoClient.settings?.captchaProvider).toBe("recaptcha");
  });

  it("links to the site's own booking and listing pages", () => {
    expect(jacoClient.links.bookPath("en")).toBe("/en/book");
    expect(jacoClient.links.bookPath("es")).toBe("/es/reservar");
    expect(jacoClient.links.bookPath("de")).toBe("/en/book");
    expect(jacoClient.links.listingPath("casa-34", "en")).toBe("/en/properties/casa-34/");
    expect(jacoClient.links.listingPath("casa-34", "es")).toBe("/es/propiedades/casa-34/");
    expect(jacoClient.links.listingPath("casa-34", "nl")).toBe("/en/properties/casa-34/");
  });

  it("uses the site's brand colours", () => {
    expect(jacoClient.brand).toMatchObject({ primaryColor: "#3A4658", accentColor: "#3A4658" });
  });

  it("allows only the site's origins", () => {
    expect(jacoClient.settings?.allowedOrigins).toEqual([
      "https://www.jacovacation.com",
      "https://jacovacation.com",
      "https://jaco-staging.reservaskalawala.com",
      "http://localhost:4321",
    ]);
    expect(jacoClient.settings?.bookingPageBaseUrl).toBe("https://www.jacovacation.com");
  });

  it("mints its own ids and tokens, never Kalawala's", () => {
    expect(jacoClient.reservationPrefix).toBe("JCO");
    expect(jacoClient.tokens).toEqual({
      portalType: "JCO-portal",
      signedType: "JCO-signed",
      signedKeyLabel: "jco-signed-token-v1",
    });
    for (const key of Object.keys(jacoClient.tokens) as (keyof typeof jacoClient.tokens)[]) {
      expect(jacoClient.tokens[key]).not.toBe(kalawalaClient.tokens[key]);
    }
  });

  it("has copy for every booking language: English and Spanish written, the rest English", () => {
    const strings = jacoClient.email.strings;
    expect(Object.keys(strings).sort()).toEqual([...BOOKING_LANGUAGES].sort());
    expect(allText(strings.es)).not.toEqual(allText(strings.en));
    for (const language of BOOKING_LANGUAGES.filter((l) => l !== "en" && l !== "es")) {
      expect(strings[language]).toBe(strings.en);
    }
  });

  it("never mentions Kalawala, Puerto Viejo or PayPal in its emails", () => {
    const text = [...allText(jacoClient.email.strings), ...allText(jacoClient.smoobuNotices)].join("\n");
    expect(text).not.toMatch(/kalawala|puerto viejo|paypal/i);
  });

  it("refuses to show bank details until they are configured", () => {
    expect(() => jacoClient.deposit.bankInfoFor(undefined)).toThrow(/not configured/);
  });

  describe("home plan", () => {
    it.each(jacoHomePlan.map((home) => home.slug))("%s fits the client's slug rule", (slug) => {
      expect(isValidSlugForClient(slug, "jaco")).toBe(true);
    });

    it("has the site's 13 homes; Condo 201 and Condo Maras 8-13 are gone", () => {
      expect(jacoHomePlan).toHaveLength(13);
      const slugs = jacoHomePlan.map((home) => home.slug);
      expect(slugs).not.toContain("condo-201");
      expect(slugs).not.toContain("condo-maras-8-13");
    });

    it("points thumbnails at the site's own /thumbs folder", () => {
      expect(jacoThumbnailUrl("casa-34")).toBe("https://www.jacovacation.com/thumbs/casa-34.jpg");
    });

    it("has unique slugs", () => {
      const slugs = jacoHomePlan.map((home) => home.slug);
      expect(new Set(slugs).size).toBe(slugs.length);
    });

    it("allows pets in houses and villas only", () => {
      for (const home of jacoHomePlan) {
        expect(home.pets).toBe(home.kind === "house" || home.kind === "villa");
      }
    });

    it("Villas Colibri holds exactly its four units' guests", () => {
      const units = jacoHomePlan.filter((home) => home.parentSlug === "villas-colibri-00");
      expect(units.map((unit) => unit.slug)).toEqual(["casa-colibri-01", "casa-colibri-02", "casa-colibri-03", "casa-colibri-04"]);
      const complex = jacoHomePlan.find((home) => home.slug === "villas-colibri-00");
      expect(complex?.guestCapacity).toBe(units.reduce((sum, unit) => sum + unit.guestCapacity, 0));
    });
  });
});
