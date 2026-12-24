/**
 * Kalawala's email copy names PayPal. A booking paid through Tilopay gets its
 * card-payment lines instead; a PayPal booking keeps the copy it always had
 * (kalawalaGolden.test.ts pins that).
 */

import { BOOKING_LANGUAGES } from "./bookingSessions";
import { kalawalaClient } from "./clients/kalawala";
import { clientWithPaymentCopy } from "./email";
import {
  renderGuestCancellationEmail,
  renderHoldCreatedEmail,
  renderPaymentPendingEmail,
  renderStaffCancellationEmail,
} from "./emailTemplates";

const input = {
  language: "en" as const,
  guestFirstName: "Ana",
  guestEmail: "ana@example.com",
  reservationPublicId: "KWL-7H3K9QPA",
  propertyName: "Casa Lirio",
  arrivalDate: "2099-06-10",
  departureDate: "2099-06-14",
  guests: 2,
  currency: "USD",
  totalAmountCents: 51000,
  holdExpiresAt: "2099-06-01T12:00:00.000Z",
  hasPortalAccess: true,
};

describe("email copy by payment method", () => {
  it("leaves PayPal bookings on the client's own copy", () => {
    expect(clientWithPaymentCopy(kalawalaClient, "paypal")).toBe(kalawalaClient);
    expect(clientWithPaymentCopy(kalawalaClient, undefined)).toBe(kalawalaClient);
  });

  it("tells a Tilopay guest of Kalawala to finish a card payment, not a PayPal one", () => {
    const client = clientWithPaymentCopy(kalawalaClient, "tilopay");
    const hold = renderHoldCreatedEmail({ ...input, client });
    expect(hold.text).toContain("Complete your card payment");
    expect(hold.text).not.toMatch(/PayPal/);

    const pending = renderPaymentPendingEmail({ ...input, client, paypalOrderId: "KWL-7H3K9QPA" });
    expect(pending.text).toContain("Payment reference");
    expect(pending.text).not.toMatch(/PayPal/);
  });

  it("has card-payment lines in every booking language", () => {
    const client = clientWithPaymentCopy(kalawalaClient, "tilopay");
    for (const language of BOOKING_LANGUAGES) {
      const strings = client.email.strings[language];
      for (const line of [
        strings.paypalOrderId,
        strings.paypalCaptureId,
        strings.holdCreated.cta,
        strings.paymentPending.intro,
        strings.paymentPending.cta,
        strings.guestCancelled.refundPending,
      ]) {
        expect(line).not.toMatch(/PayPal/);
      }
    }
  });

  it("promises deposit guests their money back by SINPE or transfer, in every language", () => {
    const client = clientWithPaymentCopy(kalawalaClient, "manual_deposit");
    for (const language of BOOKING_LANGUAGES) {
      const strings = client.email.strings[language];
      const cancelled = { ...input, client, language, refundExpected: true };

      const guest = renderGuestCancellationEmail(cancelled);
      expect(guest.text).toContain(strings.guestCancelled.refundPending);
      expect(guest.text).toContain("SINPE");
      expect(guest.text).not.toContain(strings.guestCancelled.noRefund);
      expect(guest.text).not.toMatch(/PayPal/);

      const staff = renderStaffCancellationEmail(cancelled);
      expect(staff.text).toContain(strings.staffCancelled.action);
      expect(staff.text).toContain("SINPE");
      expect(staff.text).not.toMatch(/PayPal|refund_flagged/);
    }
  });

  it("builds the swapped copy once per client and method", () => {
    expect(clientWithPaymentCopy(kalawalaClient, "tilopay")).toBe(clientWithPaymentCopy(kalawalaClient, "tilopay"));
  });
});
