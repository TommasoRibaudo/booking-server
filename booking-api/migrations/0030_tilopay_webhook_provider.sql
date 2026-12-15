-- Tilopay as a webhook provider (Tilopay card payments, Jaco).
--
-- Only the enum label, for the same reason as 0028: a new label can't be used
-- inside the transaction that adds it. Nothing in this migration run refers to
-- it; the server writes it at runtime, after the run has committed.
--
-- No row uses it until a client takes cards through Tilopay. Kalawala's
-- webhooks stay 'paypal' and 'smoobu'.

alter type webhook_provider add value if not exists 'tilopay';
