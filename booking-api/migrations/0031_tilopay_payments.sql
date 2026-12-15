-- Tilopay payments (Jaco). Additive: three nullable columns, two partial
-- unique indexes, and a widened provider/method check.
--
-- Safe in the same migration run as 0028 and 0030: nothing here casts a new
-- enum label. The check compares the enums as text, so 'tilopay' is a plain
-- string here, never an enum value used before its transaction commits.
--
-- Existing rows are all PayPal and keep satisfying the check: it only gains
-- an alternative (widened, never narrowed). The drop and re-add run in this
-- migration's single transaction, so no write ever sees the table without it.
set local lock_timeout = '5s';

alter table payments
  -- Our order number sent to Tilopay: the booking's reservation id.
  add column if not exists tilopay_order_number text,
  -- Tilopay's transaction id (`tpt`) of the approved payment.
  add column if not exists tilopay_transaction_id text,
  -- The card network's authorisation code of the approved payment.
  add column if not exists tilopay_auth_code text;

alter table payments drop constraint payments_provider_method_match;

alter table payments add constraint payments_provider_method_match check (
  (provider = 'paypal' and method = 'paypal')
  or (provider::text = 'tilopay' and method::text = 'tilopay' and tilopay_order_number is not null)
);

create unique index if not exists payments_client_tilopay_order_uidx
  on payments (client_id, tilopay_order_number)
  where tilopay_order_number is not null;

create unique index if not exists payments_client_tilopay_transaction_uidx
  on payments (client_id, tilopay_transaction_id)
  where tilopay_transaction_id is not null;
