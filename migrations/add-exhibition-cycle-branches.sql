-- =====================================================================
-- Exhibition — per-branch participation in the open season
--
-- The cycle stays org-wide (one season: rates, caps, reports, raffle). The
-- branch becomes a venue with its own lifecycle inside it:
--
--   planned       set up; opens automatically at opens_at
--   live          selling while inside its own window
--   winding_down  no new orders; approvals, delivery, cancellation and
--                 vendor payouts keep working until the queue is clear
--   closed        no new orders; history and reports stay
--
-- Only NEW ORDERS read this table. Approve/deliver/restore are gated by the
-- cycle's status (lib/exhibitionCycleGuard.js), never by the branch state, so
-- Abuja can stop selling while its pending orders are finished normally.
--
-- A branch with no row keeps the pre-migration behaviour (participating when
-- it has live goods), so this migration cannot hide an unseeded branch.
-- Safe to re-run.
-- =====================================================================

create table if not exists public.exhibition_cycle_branches (
  id bigserial primary key,
  cycle_id bigint not null references public.exhibition_cycles(id) on delete cascade,
  branch_id bigint not null references public.branches(id) on delete restrict,
  status text not null default 'planned'
    check (status in ('planned', 'live', 'winding_down', 'closed')),
  opens_at timestamptz null,
  closes_at timestamptz null,
  note text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (cycle_id, branch_id)
);

-- The (cycle_id, branch_id) unique key already indexes cycle lookups; the
-- branch index serves the foreign key and branch deletion checks.
create index if not exists exhibition_cycle_branches_branch_idx
  on public.exhibition_cycle_branches (branch_id);

-- Shared updated_at trigger, from add-coop-exhibition-module.sql. Not redefined
-- here: that would drop the search_path hardening from fix-advisor-quick-wins.
drop trigger if exists trg_exhibition_cycle_branches_updated_at on public.exhibition_cycle_branches;
create trigger trg_exhibition_cycle_branches_updated_at
before update on public.exhibition_cycle_branches
for each row execute function public.set_exhibition_updated_at();

-- ── Seed: today's participating branches become live ──────────────────
-- A branch was participating if it had active products or a stand in the
-- cycle. They inherit the cycle's window, so nothing changes for members on
-- deploy day: the same branches sell, on the same dates.
insert into public.exhibition_cycle_branches (cycle_id, branch_id, status, opens_at, closes_at, note)
select c.id, b.branch_id, 'live', c.starts_at, c.ends_at, 'Seeded live from existing participation'
from public.exhibition_cycles c
join (
  select cycle_id, branch_id
    from public.exhibition_products
   where status = 'active'
   group by cycle_id, branch_id
  union
  select cycle_id, branch_id
    from public.exhibition_vendors
   group by cycle_id, branch_id
) b on b.cycle_id = c.id
on conflict (cycle_id, branch_id) do nothing;

-- Let the API see the new table without waiting for a schema-cache refresh.
notify pgrst, 'reload schema';
