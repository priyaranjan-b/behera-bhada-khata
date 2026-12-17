-- Undoes 0042_maintenance_houses_optional.sql: an expense must cover at least
-- one house again (as 0031 left it). Expenses already saved with no house
-- stay as they are; only new saves and edits are checked. Run by hand in the
-- SQL Editor. Not a migration.

create or replace function assert_maintenance_units(p_unit_codes text[], p_kept text[])
returns void
language plpgsql
set search_path = public
as $$
declare
  v_missing text;
begin
  if coalesce(cardinality(p_unit_codes), 0) = 0 then
    raise exception 'Choose at least one house' using errcode = 'BBK00';
  end if;
  if cardinality(p_unit_codes) > 200 then
    raise exception 'Choose at most 200 houses' using errcode = 'BBK00';
  end if;
  if (select count(distinct c) from unnest(p_unit_codes) as c) <> cardinality(p_unit_codes) then
    raise exception 'Each house can only be chosen once' using errcode = 'BBK00';
  end if;
  select string_agg(c, ', ' order by c) into v_missing
  from unnest(p_unit_codes) as c
  where not exists (
    select 1 from units u where u.unit_code = c and (u.is_active or c = any (coalesce(p_kept, '{}')))
  );
  if v_missing is not null then
    raise exception 'House not found or no longer in use: %', v_missing using errcode = 'BBK00';
  end if;
end;
$$;

revoke all on function assert_maintenance_units(text[], text[]) from public, anon, authenticated;
comment on function assert_maintenance_units(text[], text[]) is null;
