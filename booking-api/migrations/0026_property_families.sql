-- Parent/child homes (docs/multi-client/listing-lifecycle-plan.md, section 4).
--
-- A complex (Villas Colibri) is a home whose units (Casas Colibri 01-04) are
-- homes too. Booking the complex takes every unit; booking a unit takes the
-- complex but not its siblings.
--
-- The rule is enforced by Postgres, so two guests booking the complex and a
-- unit at the same instant can never both get it: each hold claims inventory
-- keys, and an exclusion constraint refuses overlapping active claims.
--
--   a unit's hold         claims the unit's id
--   the complex's hold    claims every unit's id
--
-- so complex vs unit collide, siblings don't, and complex vs complex collide
-- on the existing per-property constraint. Triggers write the claims and keep
-- them in step with the hold's status, inside the statement that changes the
-- hold, so no code path can forget. Homes outside a family (all of Kalawala's)
-- claim nothing: the existing holds_no_overlapping_active_inventory still does
-- all the work for them.

alter table properties
  add column parent_property_id uuid references properties(id),
  add constraint properties_parent_not_self check (parent_property_id <> id);

create index properties_parent_idx on properties (parent_property_id) where parent_property_id is not null;

-- One level deep, same client.
create function properties_check_parent() returns trigger
language plpgsql as $$
declare
  parent record;
begin
  if new.parent_property_id is null then
    return new;
  end if;
  select id, client_id, parent_property_id into parent from properties where id = new.parent_property_id;
  if parent.client_id <> new.client_id then
    raise exception 'A home''s parent must belong to the same client.' using errcode = '23514', constraint = 'properties_parent_same_client';
  end if;
  if parent.parent_property_id is not null then
    raise exception 'A unit can''t be the parent of another home (one level only).' using errcode = '23514', constraint = 'properties_parent_one_level';
  end if;
  if exists (select 1 from properties where parent_property_id = new.id) then
    raise exception 'A complex can''t itself be a unit (one level only).' using errcode = '23514', constraint = 'properties_parent_one_level';
  end if;
  return new;
end;
$$;

create trigger properties_check_parent
  before insert or update of parent_property_id on properties
  for each row execute function properties_check_parent();

create table hold_inventory_claims (
  hold_id uuid not null references holds(id) on delete cascade,
  inventory_key uuid not null references properties(id),
  stay daterange not null,
  active boolean not null,
  client_id text not null references clients(id),
  primary key (hold_id, inventory_key),
  constraint hold_inventory_claims_no_overlap
    exclude using gist (inventory_key with =, stay with &&) where (active)
);

-- The keys a hold on this home claims: a unit its own id, a complex its units'.
create function hold_inventory_keys(p_property_id uuid) returns setof uuid
language sql stable as $$
  select id from properties where id = p_property_id and parent_property_id is not null
  union
  select id from properties where parent_property_id = p_property_id
$$;

create function hold_status_claims(p_status text) returns boolean
language sql immutable as $$
  select p_status in ('creating', 'active', 'converted')
$$;

create function holds_write_claims() returns trigger
language plpgsql as $$
begin
  if tg_op = 'INSERT' then
    insert into hold_inventory_claims (hold_id, inventory_key, stay, active, client_id)
    select new.id, key, daterange(new.arrival_date, new.departure_date, '[)'), hold_status_claims(new.status::text), new.client_id
    from hold_inventory_keys(new.property_id) as key;
  else
    update hold_inventory_claims
    set active = hold_status_claims(new.status::text),
        stay = daterange(new.arrival_date, new.departure_date, '[)')
    where hold_id = new.id;
  end if;
  return null;
end;
$$;

create trigger holds_write_claims
  after insert or update of status, arrival_date, departure_date on holds
  for each row execute function holds_write_claims();

-- When a home joins or leaves a complex, the claims of existing holds follow,
-- in the same statement. Joining is refused (exclusion violation) if the unit
-- is already booked on dates the complex is booked.
create function properties_rewrite_claims() returns trigger
language plpgsql as $$
begin
  if new.parent_property_id is not distinct from old.parent_property_id then
    return null;
  end if;

  -- Leaving: the old complex's holds no longer claim this unit, and the
  -- unit's own holds stop claiming (it is standalone now).
  if old.parent_property_id is not null then
    delete from hold_inventory_claims c
    using holds h
    where c.hold_id = h.id and c.inventory_key = new.id
      and h.property_id in (old.parent_property_id, new.id);
  end if;

  -- Joining: the new complex's holds claim this unit, and the unit's own
  -- holds claim it too.
  if new.parent_property_id is not null then
    insert into hold_inventory_claims (hold_id, inventory_key, stay, active, client_id)
    select h.id, new.id, daterange(h.arrival_date, h.departure_date, '[)'), hold_status_claims(h.status::text), h.client_id
    from holds h
    where h.property_id in (new.parent_property_id, new.id);
    -- No "on conflict do nothing": in Postgres it also swallows exclusion
    -- violations, which would let a unit join while double-booked. These
    -- claims can't exist yet (leaving deleted them; a standalone home has none).
  end if;

  return null;
end;
$$;

create trigger properties_rewrite_claims
  after update of parent_property_id on properties
  for each row execute function properties_rewrite_claims();

-- A home inserted already inside a complex (onboard --parent) has no holds yet,
-- so there is nothing to claim on insert.
