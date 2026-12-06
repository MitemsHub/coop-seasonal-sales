-- =====================================================================
-- Exhibition — browsable catalogue columns
--
-- The shop used to read every product in the branch (9,148 rows) on every
-- page load and filter, search and sort them in the browser, because the
-- shelf a product belongs to is decided by JavaScript (lib/exhibitionShelf.js)
-- from the vendor's declaration, the product's own words and the rest of that
-- stand's products. That cannot be computed per request in SQL.
--
-- So the answer is computed once and stored:
--   shelf_key   the shelf that logic puts the product on ('fashion', ...)
--   price_eff   the price the member actually pays, discount applied
--
-- With those two columns the list can be filtered, sorted and paged by
-- PostgREST with an exact count — a page of 24 instead of the whole market.
--
-- shelf_key is written when a product is created, imported or approved (those
-- routes run the same library for the product's stand). A row that reaches the
-- table by another path — a direct SQL insert, a script — is picked up by the
-- catalogue itself after the next shop request and repaired, so there is no
-- manual step: the facet read reports those stands and the catalogue places
-- them. Until that moment such a product still appears in "All" and in search,
-- it just has no shelf pill yet.
--
-- Safe to re-run.
-- =====================================================================

alter table public.exhibition_products
  add column if not exists shelf_key text;

-- The effective price: what the member pays after the approved percentage
-- discount, rounded the same way the API rounds it (lib price in
-- app/api/exhibition/catalog). A generated column keeps ORDER BY and the
-- price filter exact without trusting a client.
alter table public.exhibition_products
  add column if not exists price_eff bigint generated always as (
    round(
      coalesce(vendor_price, 0)::numeric
      * (100 - least(90, greatest(0, coalesce(discount_pct, 0)))) / 100
    )::bigint
  ) stored;

-- The browse index: every catalogue read filters on these five columns.
create index if not exists exhibition_products_browse_idx
  on public.exhibition_products (cycle_id, branch_id, status, approval_status, shelf_key);

create index if not exists exhibition_products_price_idx
  on public.exhibition_products (cycle_id, branch_id, status, approval_status, price_eff);

-- Facets for the filter bar: shelf counts, price bounds and which stands hold
-- stock. Aggregated in one round trip instead of loading the rows to count.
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
    'total', (select count(*) from live)
  )
$$;

notify pgrst, 'reload schema';
