-- migrations/zzz-atomic-order-loan-residue-tolerance.sql
--
-- Put create_food_order_atomic and check_ram_exposure_atomic on the same
-- sub-₦1 loan-residue tolerance as check_exhibition_exposure_atomic
-- (zzz-loan-residue-tolerance.sql) and lib/memberLoanEligibility.js.
--
-- Both functions are live, not legacy: /api/orders calls
-- create_food_order_atomic for every food order, and /api/ram/orders calls
-- check_ram_exposure_atomic before a RAM order. Their savings branch reads
--
--     v_savings_eligible := CASE WHEN v_outstanding > 0 THEN 0 ELSE ... END;
--     ...
--     IF v_outstanding > 0 THEN  -- refuse Savings
--
-- so a member carrying 25 kobo of interest rounding was still refused Savings
-- by the database after the routes had clamped it to zero. Clamping where
-- v_outstanding is computed fixes the savings allowance, the Savings refusal
-- and the loan ceiling together.
--
-- The patch is applied to the LIVE definition (pg_get_functiondef) rather than
-- to a copy pasted out of an older migration: both functions have been
-- redefined by many files (add-atomic-order-creation.sql first, then
-- zz-food-facility-excess.sql for food and
-- fix-atomic-exhibition-ram-cycle-cap-enforcement.sql for RAM), every overload
-- in production has to move, and a pasted copy would silently drift from what
-- is actually running. It is idempotent: a function already carrying the clamp
-- is skipped, so replaying the file is safe.

DO $patch$
DECLARE
  -- Must match the live source exactly, one occurrence per function.
  v_old CONSTANT TEXT := 'v_outstanding := v_member_loans + v_loan_exposure;';
  v_new CONSTANT TEXT := v_old || E'\n'
    || E'  -- A residue under one naira is interest rounding, not a loan: it reads\n'
    || E'  -- ₦0 on every screen. Same clamp as zzz-loan-residue-tolerance.sql and\n'
    || E'  -- lib/memberLoanEligibility.js.\n'
    || E'  IF v_outstanding < 1 THEN\n'
    || E'    v_outstanding := 0;\n'
    || E'  END IF;';
  r RECORD;
  v_def TEXT;
  v_patched TEXT;
  v_hits INTEGER;
  v_done INTEGER := 0;
BEGIN
  FOR r IN
    SELECT p.oid,
           p.proname,
           pg_get_function_identity_arguments(p.oid) AS args
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN ('create_food_order_atomic', 'check_ram_exposure_atomic')
    ORDER BY p.proname, p.oid
  LOOP
    v_def := pg_get_functiondef(r.oid);

    IF position('IF v_outstanding < 1' IN v_def) > 0 THEN
      RAISE NOTICE '%(%): already residue-tolerant, skipped', r.proname, r.args;
      CONTINUE;
    END IF;

    -- Exactly one occurrence, or this is not the function we think it is.
    v_hits := (length(v_def) - length(replace(v_def, v_old, ''))) / length(v_old);
    IF v_hits <> 1 THEN
      RAISE EXCEPTION '%(%): expected 1 outstanding line, found % — refusing to patch',
        r.proname, r.args, v_hits;
    END IF;

    v_patched := replace(v_def, v_old, v_new);
    EXECUTE v_patched;

    v_done := v_done + 1;
    RAISE NOTICE '%(%): sub-naira loan residue now reads as no loan', r.proname, r.args;
  END LOOP;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN ('create_food_order_atomic', 'check_ram_exposure_atomic')
  ) THEN
    RAISE EXCEPTION 'neither atomic function exists — check the schema before replaying';
  END IF;

  RAISE NOTICE 'atomic order functions patched: %', v_done;
END
$patch$;
