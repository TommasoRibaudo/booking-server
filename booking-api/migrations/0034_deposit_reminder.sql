-- One reminder email per manual-deposit booking whose receipt has not been
-- uploaded by the time two thirds of the hold has passed (see
-- src/depositReminder.ts). The timestamp is set when the reminder is claimed,
-- so the scheduled worker never sends it twice.
alter table booking_sessions
  add column if not exists deposit_reminder_sent_at timestamptz;
