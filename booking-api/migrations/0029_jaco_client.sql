-- Jaco Vacation, the second client (docs/multi-client/HANDOFF-phase3.md, step 3).
--
-- Registers the client so its homes can be onboarded (properties.client_id
-- references clients.id). `active` stays false, and the API serves nothing for
-- Jaco until BOOKING_API_ENABLED_CLIENTS names it, so this changes nothing in
-- production. Homes are added with `npm run property -- onboard jaco ...`.
insert into clients (id, name, active)
values ('jaco', 'Jaco Vacation', false)
on conflict (id) do nothing;
