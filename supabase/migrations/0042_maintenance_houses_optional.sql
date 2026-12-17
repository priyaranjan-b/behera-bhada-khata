-- Maintenance expenses may cover no house (D35, amended).
--
-- Some costs aren't about a particular house: the society's common charges,
-- a lawyer, a ledger book. Such an expense has no maintenance_expense_units
-- rows; it still counts in every total, which sum maintenance_expenses.amount
-- (the Maintenance cards and table, Earnings), and simply appears in no
-- house's or tower's figures.
--
-- Only the "at least one house" check goes. A null list is still refused:
-- update_maintenance_expense keeps the houses in the list (`<> all`), and a
-- null there would silently keep them all. create_/update_maintenance_expense
-- already split an empty list into no rows (maintenance_shares) and drop
-- every house on an edit to none.
-- Safe to run again. Undo: supabase/rollback/0042_maintenance_houses_optional.sql.

create or replace function assert_maintenance_units(p_unit_codes text[], p_kept text[])
returns void
language plpgsql
set search_path = public
as $$
declare
  v_missing text;
begin
  if p_unit_codes is null then
    raise exception 'Give the houses, or none' using errcode = 'BBK00';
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

-- create or replace keeps 0031's grants; restated so this file stands alone.
revoke all on function assert_maintenance_units(text[], text[]) from public, anon, authenticated;

comment on function assert_maintenance_units(text[], text[]) is
  'The houses an expense may cover: none or more (0042), each once, existing and in use - or already on it (p_kept).';
