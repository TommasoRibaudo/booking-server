-- How many Tilopay payment pages a booking has asked for. Tilopay's order
-- numbers are "unique forever": reusing one is refused as a duplicate
-- transaction (first seen with a real guest on 2026-12-23). So every page gets
-- its own number, the reservation id and then "-2", "-3"..., and this count is
-- enough to list them all again.
--
-- Existing rows had one number for every page, which is what 1 means.
set local lock_timeout = '5s';

alter table payments
  add column if not exists tilopay_attempts integer not null default 1
  check (tilopay_attempts >= 1);
