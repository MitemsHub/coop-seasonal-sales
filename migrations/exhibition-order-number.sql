-- migrations/exhibition-order-number.sql
--
-- === SUPERSEDED — DO NOT APPLY THE OLD BODY ===
--
-- This was the first attempt at sequential exhibition invoice numbers. It set
-- the default to a bare sequence value:
--   alter column order_id set default (nextval('exhibition_order_number_seq')::text);
-- so new invoices would read "1092" instead of "EXH1092", and it also moved the
-- sequence with a setval() that could disagree with the numbers already in use.
-- Re-running it on the live database would quietly change the format of every
-- new invoice (no EXH prefix) and desynchronise the sequence.
--
-- The live definition is only in:
--   migrations/fix-exhibition-order-number-width.sql
-- which sets order_id to 'EXH' || nextval(...)::text (cannot truncate) and keeps
-- the sequence ahead of every number already used. Apply that file instead; it
-- is idempotent and safe to re-run.
--
-- This file now changes nothing.

DO $$
BEGIN
  RAISE NOTICE 'exhibition-order-number.sql is superseded by fix-exhibition-order-number-width.sql; nothing was changed.';
END $$;

-- ---------------------------------------------------------------------------
-- Historical body, kept for reference only — deliberately commented out.
--
-- create sequence if not exists exhibition_order_number_seq start 1;
--
-- select setval(
--   'exhibition_order_number_seq',
--   greatest(
--     coalesce((select max(order_id::bigint) from exhibition_orders where order_id ~ '^[0-9]+$'), 0) + 1,
--     1
--   ),
--   false
-- );
--
-- alter table exhibition_orders
--   alter column order_id set default (nextval('exhibition_order_number_seq')::text);
-- ---------------------------------------------------------------------------
