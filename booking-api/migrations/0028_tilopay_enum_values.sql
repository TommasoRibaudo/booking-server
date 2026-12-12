-- Tilopay as a card-payment provider (docs/multi-client/HANDOFF-phase3.md).
--
-- Only the enum labels. scripts/migrate.js runs every pending migration in one
-- transaction, and a new enum label can't be used until that transaction
-- commits (see 0014_manual_deposit.sql). So nothing that references 'tilopay'
-- (the payments check, columns, indexes) may ship in the same run: it comes in
-- a later migration, deployed after this one.
--
-- No row uses these labels until a client is configured with
-- payments.provider = "tilopay". Kalawala stays on PayPal.

alter type payment_provider add value if not exists 'tilopay';
alter type payment_method add value if not exists 'tilopay';
