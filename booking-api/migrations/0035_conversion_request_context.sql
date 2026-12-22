-- The checkout request's page, IP address and browser, kept so a sale confirmed
-- later (staff deposit confirmation, PayPal webhook, reconciliation sweep) can
-- still be reported to Meta with them. By then the request in hand belongs to
-- staff or a provider, not the guest.
--
-- Meta requires event_source_url and client_user_agent on website events, and
-- matches on client_ip_address.
--
-- Written at hold creation only, and only when the guest accepted marketing
-- cookies. Searches use the live request and store nothing here.
alter table booking_sessions
  add column if not exists conversion_source_url text,
  add column if not exists conversion_client_ip text,
  add column if not exists conversion_user_agent text;
