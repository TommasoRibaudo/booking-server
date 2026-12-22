import { renderGuestCancellationEmail, renderStaffDepositReviewEmail, strings } from "./emailTemplates";

function keyShape(value: unknown): unknown {
  if (typeof value === "function") return "function";
  if (typeof value !== "object" || value === null) return typeof value;
  const entries = Object.keys(value as Record<string, unknown>)
    .sort()
    .map((key) => [key, keyShape((value as Record<string, unknown>)[key])] as const);
  return Object.fromEntries(entries);
}

function collectStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") {
    out.push(value);
  } else if (value && typeof value === "object") {
    Object.values(value).forEach((v) => collectStrings(v, out));
  }
  return out;
}

const locales = Object.keys(strings) as Array<keyof typeof strings>;

test.each(locales.filter((locale) => locale !== "en"))(
  "emailTemplates strings exposes the same keys in English and %s",
  (locale) => {
    expect(keyShape(strings[locale])).toEqual(keyShape(strings.en));
  }
);

test.each(locales)("emailTemplates strings has non-empty %s copy", (locale) => {
  for (const value of collectStrings(strings[locale])) {
    expect(value).toEqual(expect.stringMatching(/\S/));
  }
});

// A guest's name, email and cancellation reason are typed by the guest and land
// in staff inboxes. The staff deposit email prints them directly above the link
// that confirms a booking, so markup in them must never survive as markup.
describe("guest-supplied text in HTML emails", () => {
  const hostileName = `<a href="https://evil.example/pay">Confirm here</a><img src='https://evil.example/?`;
  const base = {
    language: "en" as const,
    guestFirstName: hostileName,
    guestEmail: `"><script>alert(1)</script>@evil.example`,
    reservationPublicId: "KWL-ABCD1234",
    propertyName: "Casa Geco",
    arrivalDate: "2027-01-10",
    departureDate: "2027-01-14",
    guests: 2,
  };

  test("the staff deposit review email escapes the guest's name and email", () => {
    const confirmUrl = "https://api.kalawala.test/api/staff/deposit-review/aaa.bbb.ccc";
    const { html, text } = renderStaffDepositReviewEmail({
      ...base,
      depositConfirmUrl: confirmUrl,
      depositRejectUrl: "https://api.kalawala.test/api/staff/deposit-review/ddd.eee.fff",
    });

    expect(html).not.toContain("<a href=\"https://evil.example");
    expect(html).not.toContain("<img src='https://evil.example");
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;a href=&quot;https://evil.example/pay&quot;&gt;");
    // The real link is still a link, and the only one pointing at the confirm route.
    expect(html).toContain(`<a href="${confirmUrl}"`);
    // Plain text is not HTML: it carries the guest's text as typed.
    expect(text).toContain(hostileName);
  });

  test("guest emails escape the greeting and the cancellation reason", () => {
    const { html } = renderGuestCancellationEmail({
      ...base,
      cancellationReason: `<img src=x onerror=alert(1)>`,
    });

    expect(html).not.toContain("<img src=x");
    expect(html).not.toContain("<a href=\"https://evil.example");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });
});
