-- Per-client slug rule (docs/multi-client/HANDOFF-phase3.md, section 3, step 2).
--
-- Kalawala's slugs are letters and digits ("Geco", "VillaMar") and its page
-- URLs depend on that, so its rule is unchanged. Other clients use lowercase
-- words joined by hyphens, matching their sites' URLs ("casa-jenga").
--
-- english_slug and spanish_slug keep the same derivation for every client.
-- Jaco's sites never read spanish_slug; it only has to be unique.
set local lock_timeout = '5s';

alter table properties drop constraint properties_slug_format;

alter table properties add constraint properties_slug_format check (
  (
    case
      when client_id = 'kalawala' then canonical_slug ~ '^[A-Za-z0-9]+$'
      else canonical_slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'
    end
  )
  and english_slug = canonical_slug
  and spanish_slug = canonical_slug || 'ES'
);
