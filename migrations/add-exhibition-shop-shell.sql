-- =====================================================================
-- Exhibition — shop shell in one round trip
--
-- The paged catalogue still answered the member's first request in four
-- sequential database waves (member + season, stands + categories +
-- participation, branches, page + facets, stock holds), and each wave costs a
-- network round trip: 840ms of the measured 1.4s, with the browser waiting on
-- TTFB for all of it.
--
-- This function returns the part of the shop that is the same for everyone at
-- a pickup location — the season, the member's branch, which branches are
-- selling, the categories and the stands — as one JSON document. The route then
-- needs only one more read: the page itself, with the other members' stock
-- holds embedded.
--
-- The rules about when a branch is selling stay in lib/exhibitionBranchAccess.js
-- (the participation row is returned, not interpreted here), so the shop, the
-- desk and this function cannot disagree about dates.
--
-- Safe to re-run.
-- =====================================================================

create or replace function public.exhibition_shop_shell(p_member_id text)
returns jsonb
language plpgsql
stable
security invoker
set search_path = public
as $$
declare
  v_cycle record;
  v_member record;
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

  select member_id, full_name, branch_id
    into v_member
    from public.members
   where member_id = p_member_id;

  if v_cycle.id is null then
    return jsonb_build_object(
      'cycle', null,
      'cycle_open', false,
      'member_found', v_member.member_id is not null,
      'member_branch_id', v_member.branch_id,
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
    'member_found', v_member.member_id is not null,
    'member_branch_id', v_member.branch_id,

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
