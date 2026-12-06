-- =====================================================================
-- Exhibition — facet counts, plus what is missing a shelf
--
-- A product can reach the catalogue without going through the product or
-- import route: a direct SQL insert, a script, or a pending listing that is
-- approved later. Those rows carry a null shelf_key, so the dedicated repair
-- endpoint had to be remembered and the product had no shelf pill until
-- someone ran it.
--
-- The facet read already counts every sellable row in the branch, so it now
-- also reports how many have no shelf and which stands they belong to. The
-- catalogue repairs exactly those stands on its next read (lib/
-- exhibitionShelfRepair.js), so a product that appears from any direction
-- picks up its shelf without an operator step.
--
-- COUNT(*) is over the same `live` set the other facets use, so the shelf
-- counts sum to `total` as soon as nothing is unshelved.
--
-- Safe to re-run.
-- =====================================================================

create or replace function public.exhibition_catalog_facets(p_cycle_id bigint, p_branch_id bigint)
returns jsonb
language sql
stable
security invoker
set search_path = public
as $$
  with live as (
    select shelf_key, price_eff, vendor_id
      from public.exhibition_products
     where cycle_id = p_cycle_id
       and branch_id = p_branch_id
       and status = 'active'
       and approval_status = 'approved'
  ),
  missing as (
    select vendor_id from live where shelf_key is null
  )
  select jsonb_build_object(
    'shelves', coalesce((
      select jsonb_agg(jsonb_build_object('key', k, 'count', n) order by n desc, k)
        from (select coalesce(shelf_key, 'other') as k, count(*) as n from live group by 1) s
    ), '[]'::jsonb),
    'price_min', (select min(price_eff) from live),
    'price_max', (select max(price_eff) from live),
    'vendors', coalesce((
      select jsonb_agg(jsonb_build_object('id', vendor_id, 'count', n) order by vendor_id)
        from (select vendor_id, count(*) as n from live group by 1) v
    ), '[]'::jsonb),
    'total', (select count(*) from live),
    'unshelved', (select count(*) from missing),
    'unshelved_vendors', coalesce((
      select jsonb_agg(distinct vendor_id)
        from missing
       where vendor_id is not null
    ), '[]'::jsonb)
  )
$$;

notify pgrst, 'reload schema';
