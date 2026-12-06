-- migrations/add-exhibition-raffle-draws-branch.sql
-- Which location a raffle draw was for.
--
-- The desk now draws one branch at a time, so a Lagos draw and an Abuja draw in
-- the same season looked identical in Past draws — the season only. Each row
-- records the pickup location the entries were loaded for, and its name at the
-- time of the draw (a branch can be renamed later; the audit should say what
-- the desk saw).
--
-- A draw with no location (the "All locations" view) keeps branch_id null and
-- an empty name, and the page shows it as a season-wide draw.
--
-- Idempotent: safe to re-run.
alter table exhibition_raffle_draws
  add column if not exists branch_id bigint references branches(id) on delete set null;

alter table exhibition_raffle_draws
  add column if not exists branch_name text not null default '';

create index if not exists idx_exhibition_raffle_draws_branch
  on exhibition_raffle_draws (cycle_id, branch_id, drawn_at desc);
