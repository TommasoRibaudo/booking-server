/**
 * Kalawala's cancellation lines for bookings paid by SINPE Móvil or bank
 * transfer. The main copy (emailStrings.ts) names PayPal; a deposit has no
 * provider transaction, so staff send the money back by hand.
 */

import type { BookingLanguage } from "../../bookingSessions";
import type { ProviderEmailStrings } from "../types";

export const kalawalaDepositEmailStrings: Record<BookingLanguage, ProviderEmailStrings> = {
  en: {
    guestCancelled: {
      refundPending:
        "We will refund the full amount you paid, by SINPE Móvil or bank transfer. Our team sends refunds by hand, so it can take a few business days. We may contact you to confirm the account.",
    },
    staffCancelled: {
      action: "Send the full amount back to the guest by SINPE Móvil or bank transfer. Confirm with them which number or account to use.",
    },
  },
  es: {
    guestCancelled: {
      refundPending:
        "Te devolveremos el monto completo que pagaste, por SINPE Móvil o transferencia bancaria. Nuestro equipo hace los reembolsos a mano, así que puede tardar algunos días hábiles. Es posible que te contactemos para confirmar la cuenta.",
    },
    staffCancelled: {
      action: "Devuelve el monto completo al huésped por SINPE Móvil o transferencia bancaria. Confirma con el huésped a qué número o cuenta enviarlo.",
    },
  },
  de: {
    guestCancelled: {
      refundPending:
        "Wir erstatten Ihnen den vollen bezahlten Betrag per SINPE Móvil oder Banküberweisung. Unser Team bearbeitet Rückerstattungen manuell, daher kann es einige Werktage dauern. Eventuell kontaktieren wir Sie, um das Konto zu bestätigen.",
    },
    staffCancelled: {
      action: "Überweisen Sie dem Gast den vollen Betrag per SINPE Móvil oder Banküberweisung zurück. Klären Sie mit dem Gast, welche Nummer oder welches Konto verwendet werden soll.",
    },
  },
  fr: {
    guestCancelled: {
      refundPending:
        "Nous vous rembourserons la totalité du montant payé, par SINPE Móvil ou virement bancaire. Notre équipe effectue les remboursements à la main, cela peut donc prendre quelques jours ouvrés. Nous vous contacterons peut-être pour confirmer le compte.",
    },
    staffCancelled: {
      action: "Remboursez la totalité du montant au client par SINPE Móvil ou virement bancaire. Confirmez avec lui le numéro ou le compte à utiliser.",
    },
  },
  it: {
    guestCancelled: {
      refundPending:
        "Ti rimborseremo l'intero importo pagato, tramite SINPE Móvil o bonifico bancario. Il nostro team gestisce i rimborsi a mano, quindi possono servire alcuni giorni lavorativi. Potremmo contattarti per confermare il conto.",
    },
    staffCancelled: {
      action: "Restituisci l'intero importo all'ospite tramite SINPE Móvil o bonifico bancario. Conferma con l'ospite quale numero o conto usare.",
    },
  },
  pt: {
    guestCancelled: {
      refundPending:
        "Vamos reembolsar o valor total que você pagou, por SINPE Móvil ou transferência bancária. Nossa equipe faz os reembolsos manualmente, então pode levar alguns dias úteis. Talvez entremos em contato para confirmar a conta.",
    },
    staffCancelled: {
      action: "Devolva o valor total ao hóspede por SINPE Móvil ou transferência bancária. Confirme com o hóspede qual número ou conta usar.",
    },
  },
  he: {
    guestCancelled: {
      refundPending:
        "נחזיר לכם את מלוא הסכום ששילמתם, ב-SINPE Móvil או בהעברה בנקאית. הצוות שלנו מבצע החזרים באופן ידני, ולכן זה עשוי לקחת כמה ימי עסקים. ייתכן שניצור איתכם קשר כדי לאשר את פרטי החשבון.",
    },
    staffCancelled: {
      action: "החזירו לאורח את מלוא הסכום ב-SINPE Móvil או בהעברה בנקאית. ודאו עם האורח לאיזה מספר או חשבון לשלוח.",
    },
  },
  hi: {
    guestCancelled: {
      refundPending:
        "हम आपकी चुकाई गई पूरी राशि SINPE Móvil या बैंक ट्रांसफर से वापस करेंगे। हमारी टीम रिफंड मैन्युअल रूप से भेजती है, इसलिए इसमें कुछ कार्यदिवस लग सकते हैं। खाते की पुष्टि के लिए हम आपसे संपर्क कर सकते हैं।",
    },
    staffCancelled: {
      action: "मेहमान को पूरी राशि SINPE Móvil या बैंक ट्रांसफर से वापस भेजें। किस नंबर या खाते पर भेजनी है, इसकी पुष्टि मेहमान से करें।",
    },
  },
  nl: {
    guestCancelled: {
      refundPending:
        "We betalen het volledige bedrag dat je hebt betaald terug via SINPE Móvil of bankoverschrijving. Ons team verwerkt terugbetalingen handmatig, dus het kan een paar werkdagen duren. Mogelijk nemen we contact met je op om de rekening te bevestigen.",
    },
    staffCancelled: {
      action: "Betaal het volledige bedrag terug aan de gast via SINPE Móvil of bankoverschrijving. Bevestig met de gast welk nummer of welke rekening je moet gebruiken.",
    },
  },
};
