-- =====================================================================
-- Exhibition — the shop shell without a member
--
-- The shell (season, selling branches, categories, stands) is the same for
-- every member at a pickup location. It was still memoised per server
-- instance, so a member whose first request landed on a cold Vercel instance
-- paid the read again; sharing it properly needs a key that is the same for
-- every member, and the member-scoped function below cannot provide one.
--
-- This overload returns exactly that shared document. The member's own branch
-- no longer comes from here: the signed member session already carries
-- branch_id, so the route reads it from the token instead of a table.
--
-- The member-scoped exhibition_shop_shell(text) stays for anything already
-- calling it. Safe to re-run.
-- =====================================================================

create or replace function public.exhibition_shop_shell()
returns jsonb
language plpgsql
stable
security invoker
set search_path = public
as $$
declare
  v_cycle record;
begin
  select id, name, code, status, starts_at, ends_at, loan_interest_rate_pct
    into v_cycle
    from public.exhibition_cycles
   where status = 'active'
   order by created_at desc
   limit 1;

  if v_cycle.id is null then
    select id, name, code, status, starts_at, ends_at, loan_interest_rate_pct
      into v_cycle
      from public.exhibition_cycles
     order by created_at desc
     limit 1;
  end if;

  if v_cycle.id is null then
    return jsonb_build_object(
      'cycle', null,
      'cycle_open', false,
      'branches', '[]'::jsonb,
      'categories', '[]'::jsonb,
      'vendors', '[]'::jsonb
    );
  end if;

  return jsonb_build_object(
    'cycle', jsonb_build_object(
      'id', v_cycle.id,
      'name', v_cycle.name,
      'code', v_cycle.code,
      'status', v_cycle.status,
      'starts_at', v_cycle.starts_at,
      'ends_at', v_cycle.ends_at,
      'loan_interest_rate_pct', v_cycle.loan_interest_rate_pct
    ),
    'cycle_open', v_cycle.status = 'active',

    -- Pickup locations that both sell in this season (the participation row is
    -- handed to the route, which applies the date rules) and actually hold a
    -- sellable product.
    'branches', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', b.id,
               'code', b.code,
               'name', b.name,
               'participation', case
                 when p.id is null then null
                 else jsonb_build_object(
                   'status', p.status,
                   'opens_at', p.opens_at,
                   'closes_at', p.closes_at
                 )
               end
             ) order by b.name)
        from (
          select distinct v.branch_id
            from public.exhibition_vendors v
           where v.cycle_id = v_cycle.id
             and v.status = 'active'
             and v.branch_id is not null
             and exists (
               select 1
                 from public.exhibition_products pr
                where pr.cycle_id = v_cycle.id
                  and pr.branch_id = v.branch_id
                  and pr.status = 'active'
                  and pr.approval_status = 'approved'
             )
        ) vb
        join public.branches b on b.id = vb.branch_id
        left join public.exhibition_cycle_branches p
               on p.cycle_id = v_cycle.id and p.branch_id = vb.branch_id
    ), '[]'::jsonb),

    'categories', coalesce((
      select jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name)
                       order by c.sort_order nulls last, c.name)
        from public.exhibition_categories c
       where c.cycle_id = v_cycle.id
    ), '[]'::jsonb),

    'vendors', coalesce((
      select jsonb_agg(to_jsonb(v) - 'created_at' - 'updated_at' order by v.name)
        from public.exhibition_vendors v
       where v.cycle_id = v_cycle.id
         and v.status = 'active'
    ), '[]'::jsonb)
  );
end
$$;

notify pgrst, 'reload schema';
