/**
 * Jaco Vacation (jacovacation.com), the second client
 * (docs/multi-client/HANDOFF-phase3.md).
 *
 * Registered, not enabled: it serves nothing until BOOKING_API_ENABLED_CLIENTS
 * names it. Values marked PENDING still need input from the owner; enabling is
 * blocked until they are filled in.
 *
 * Cards go through Tilopay (decided 2026-12-12), so Jaco has no PayPal routes.
 */

import type { ClientConfig } from "../types";
import { jacoEmailStrings } from "./emailStrings";
import { jacoProperties } from "./properties";

const WHATSAPP_URL = "https://wa.me/50689224405";
const CONTACT_EMAIL = "diana@jacovacation.com";

export const jacoClient: ClientConfig = {
  id: "jaco",
  name: "Jaco Vacation",
  // From the site's design tokens (2026-12-12). Emails have no hover state, so
  // the button hover (#2F3949) and the gold accent (#B9864A) have no slot here.
  brand: {
    name: "Jaco Vacation",
    primaryColor: "#3A4658",
    accentColor: "#3A4658",
    emailFontFamily: "Arial,Helvetica,sans-serif",
  },

  properties: jacoProperties,

  // The site is in English and Spanish. Every other booking language gets the
  // English pages. No trailing slash on bookPath: card payments return to
  // `${bookPath}/return`, which the site serves.
  links: {
    siteOrigin: "https://www.jacovacation.com",
    bookPath: (language) => (language === "es" ? "/es/reservar" : "/en/book"),
    listingPath: (slug, language) => (language === "es" ? `/es/propiedades/${slug}/` : `/en/properties/${slug}/`),
  },

  email: {
    strings: jacoEmailStrings,
    defaultContactEmail: CONTACT_EMAIL,
    defaultContactWhatsAppUrl: WHATSAPP_URL,
    templateFallbackContactEmail: CONTACT_EMAIL,
  },

  // Jaco has no PayPal routes (payments.provider below); these are required by
  // the type and never sent.
  paypal: {
    brandName: "Jaco Vacation",
    orderDescription: ({ propertyName, arrivalDate, departureDate, nights, language }) =>
      language === "es"
        ? `Jaco Vacation ${propertyName}: ${arrivalDate} a ${departureDate} (${nights} noches)`
        : `Jaco Vacation ${propertyName}: ${arrivalDate} to ${departureDate} (${nights} nights)`,
  },

  // Bank deposit only until a live Tilopay payment has passed. Turning cards
  // on is this flag, plus settings.tilopay.environment set to the mode of
  // Diana's Tilopay account.
  payments: { provider: "tilopay", cardEnabled: false },

  smoobuNotices: {
    paypalHoldPrefix: "Jaco Vacation card payment provisional hold.",
    depositHoldPrefix: "Jaco Vacation manual deposit hold.",
    depositConfirmed: ({ confirmedAt, reservationPublicId }) =>
      `Jaco Vacation manual deposit CONFIRMED by staff on ${confirmedAt}. Reservation ${reservationPublicId}.`,
    watchdogHold: ({ propertyName, arrivalDate, departureDate, holdId }) =>
      `Jaco Vacation website booking: ${propertyName} ${arrivalDate} to ${departureDate} (hold ${holdId}).`,
  },

  deposit: {
    contactMethods: [
      { type: "whatsapp", label: "+506 8922 4405", url: WHATSAPP_URL },
      { type: "email", label: CONTACT_EMAIL, url: `mailto:${CONTACT_EMAIL}` },
    ],
    // PENDING: Jaco's bank and SINPE details. Refusing is safer than showing a
    // guest the wrong account to pay into.
    bankInfoFor: () => {
      throw new Error("Jaco Vacation's bank and SINPE details are not configured yet.");
    },
  },

  reservationPrefix: "JCO",

  // Fixed for good once Jaco is live: changing any of these logs every guest
  // out of the portal and voids every deposit and staff link already sent.
  tokens: {
    portalType: "JCO-portal",
    signedType: "JCO-signed",
    signedKeyLabel: "jco-signed-token-v1",
  },

  settings: {
    // The staging site (jaco-vacation-web docs/STAGING_SETUP.md) and
    // http://localhost:4321 are for testing the site; remove both at launch.
    allowedOrigins: [
      "https://www.jacovacation.com",
      "https://jacovacation.com",
      "https://jaco-staging.reservaskalawala.com",
      "http://localhost:4321",
    ],
    bookingPageBaseUrl: "https://www.jacovacation.com",
    // PENDING: Jaco's Smoobu customer id and the channel holds go on.
    smoobu: { customerId: 0, holdChannelId: 11 },
    // The site sends Google reCAPTCHA v3 tokens. Its secret key goes in
    // Jaco's own secret entry (captchaSecretKey). Hold lifetimes are the
    // server's until the owner asks for others.
    captchaProvider: "recaptcha",
    // PENDING: "production" once the account is live. Until then only test
    // payments can confirm a booking.
    tilopay: { environment: "test" },
    email: {
      // PENDING: the SES sender (needs the jacovacation.com identity, DKIM at Wix)
      // and the staff notification address.
      fromAddress: "reservas@jacovacation.com",
      contactEmail: CONTACT_EMAIL,
      contactWhatsAppUrl: WHATSAPP_URL,
    },
  },

  // PENDING: confirm with the owner. Kalawala's rules for now: check-in 15:00
  // Costa Rica time, self-cancel until 24 hours before.
  cancellation: {
    checkInHourLocal: 15,
    utcOffsetHours: 6,
    cutoffHours: 24,
  },
};
