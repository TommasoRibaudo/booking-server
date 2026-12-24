/**
 * Kalawala's settings: the values that used to be hard-coded across the
 * booking API, moved here unchanged. kalawalaGolden.test.ts pins what they
 * produce (emails, PayPal and Smoobu payloads, API responses); any change here
 * that alters Kalawala's output fails those snapshots.
 */

import type { BookingProperty } from "../../propertyCatalog";
import type { BankAccount, ClientConfig } from "../types";
import { kalawalaDepositEmailStrings } from "./depositEmailStrings";
import { kalawalaEmailStrings } from "./emailStrings";
import { kalawalaTilopayEmailStrings } from "./tilopayEmailStrings";
import { kalawalaProperties } from "./properties";

/** Properties managed under Xelion srl (Geco, Rana, Pappagallo, Tucano). */
const XELION_BANK: BankAccount = {
  accountHolder: "Xelion srl",
  colonesIban: "CR61010200009629385364",
  dolaresIban: "CR71010200009629385281",
};

/** Properties managed under AO DIMME (VillaMar, VillaCoral, Areka, Plumeria, Giulia, Lirio, Delfin). */
const DIMME_BANK: BankAccount = {
  accountHolder: "AO DIMME",
  colonesIban: "CR84010200009660483247",
  dolaresIban: "CR94010200009660483164",
};

const XELION_SLUGS = new Set(["Geco", "Rana", "Pappagallo", "Tucano"]);

function bankAccountForProperty(property: BookingProperty | undefined): BankAccount {
  if (property && XELION_SLUGS.has(property.slug)) {
    return XELION_BANK;
  }
  return DIMME_BANK;
}

export const kalawalaClient: ClientConfig = {
  id: "kalawala",
  name: "Kalawala",
  brand: {
    name: "Kalawala",
    primaryColor: "#0B3028",
    accentColor: "#294F44",
    emailFontFamily: "'Urbanist',Arial,sans-serif",
  },

  properties: kalawalaProperties,

  links: {
    siteOrigin: "https://www.reservaskalawala.com",
    // The SPA registers "book" under a locale prefix only ("/en/book",
    // "/es/book"); a bare "/book" 404s. See frontendLinks.ts.
    bookPath: (language) => (language === "es" ? "/es/book" : "/en/book"),
    // Mirrors the frontend's `pathForKey` rule: English keeps the bare root,
    // every other locale gets a `/:locale/` prefix on the same slug.
    listingPath: (slug, language) => (language === "en" ? `/${slug}` : `/${language}/${slug}`),
  },

  email: {
    strings: kalawalaEmailStrings,
    defaultContactEmail: "reservas.kalawala@gmail.com",
    defaultContactWhatsAppUrl: "https://wa.me/50684632276",
    templateFallbackContactEmail: "reservations@kalawala.com",
    // The main copy names PayPal; a Tilopay booking gets card-payment lines, and
    // a SINPE or bank-transfer one its own refund lines.
    providerStrings: { tilopay: kalawalaTilopayEmailStrings, manual_deposit: kalawalaDepositEmailStrings },
  },

  // PayPal stays the main provider. Tilopay is offered beside it, with
  // its credentials in kalawala/prod/booking-api. To turn it off, set
  // `cardEnabled: false` below. tilopayEnvironment must match the mode of
  // Kalawala's Tilopay account.
  payments: {
    provider: "paypal",
    alsoAccept: [{ provider: "tilopay", cardEnabled: true }],
    tilopayEnvironment: "production",
    // BAC Minicuotas. The terms (12, 18, 24 and 36 months) are ticked in
    // Tilopay's panel; turn this off before unticking them there.
    tilopayInstallments: { enabled: true },
  },

  paypal: {
    brandName: "Kalawala",
    orderDescription: ({ propertyName, arrivalDate, departureDate, nights, language }) =>
      language === "es"
        ? `Kalawala ${propertyName} — ${arrivalDate} a ${departureDate} (${nights} noches)`
        : `Kalawala ${propertyName} — ${arrivalDate} to ${departureDate} (${nights} nights)`,
  },

  smoobuNotices: {
    paypalHoldPrefix: "Kalawala PayPal provisional hold.",
    tilopayHoldPrefix: "Kalawala Tilopay card provisional hold.",
    depositHoldPrefix: "Kalawala manual deposit hold.",
    depositConfirmed: ({ confirmedAt, reservationPublicId }) =>
      `Kalawala manual deposit CONFIRMED by staff on ${confirmedAt}. Reservation ${reservationPublicId}.`,
    watchdogHold: ({ propertyName, arrivalDate, departureDate, holdId }) =>
      `Kalawala website booking — ${propertyName} ${arrivalDate} to ${departureDate} (hold ${holdId}).`,
  },

  deposit: {
    contactMethods: [
      {
        type: "whatsapp",
        label: "+506 8463 2276",
        url: "https://wa.me/50684632276",
      },
      {
        type: "email",
        label: "reservas.kalawala@gmail.com",
        url: "mailto:reservas.kalawala@gmail.com",
      },
    ],
    bankInfoFor: (property) => ({
      sinpePhone: "8772 7355",
      sinpeName: "Luciano Ribaudo",
      bankAccount: bankAccountForProperty(property),
    }),
  },

  reservationPrefix: "KWL",

  // Fixed for good: changing any of these logs every guest out of the portal
  // and voids every deposit and staff link already sent.
  tokens: {
    portalType: "KWL-portal",
    signedType: "KWL-signed",
    signedKeyLabel: "kwl-signed-token-v1",
  },

  cancellation: {
    // 15:00 in Costa Rica, UTC-6 year round (no DST since 1992).
    checkInHourLocal: 15,
    utcOffsetHours: 6,
    cutoffHours: 24,
  },
};
