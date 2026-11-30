-- migrations/zz-exhibition-exposure-facility.sql
--
-- ORDERING: this must be the last file that defines
-- check_exhibition_exposure_atomic. Every definition of it is a CREATE OR
-- REPLACE, so the last writer wins, and twelve files replace it. The newest of
-- them by name — fix-exhibition-food-loan-principal.sql — predates the season
-- grace pools, so a database built by applying this folder in name order used
-- to finish on a definition older than the one the Checker runs. The `zz-`
-- prefix is that ordering, not a version: any later change to this function
-- belongs in a file that still sorts last.
--
-- The definition this replaces was never a migration: it was applied straight
-- to the live database on top of exhibition-food-exposure-year.sql without
-- being written down here. It is recorded verbatim in
-- scripts/exposure-fn-backups/check_exhibition_exposure_atomic_PRE-excess-once-2026-11-30T11-18-16-516Z.sql,
-- and the body below is that definition with the two corrections described
-- next. Nothing else in it changed.
--
-- Two faults on the same card:
--
-- 1. The grade pool was charged twice for the same borrowing. Once five times
--    savings runs out, the pool branch subtracts the season's WHOLE exhibition
--    borrowing from the pool — but part of that borrowing was already paid for
--    out of the savings space before it ran out. A22973 (savings ₦882,729,
--    loans on file ₦2,911,874, Assistant Manager pool ₦2,000,000) borrowed
--    ₦2,900,000 on Loan. ₦1,501,772 of it came out of their savings space and
--    ₦1,398,228 out of the pool, so ₦601,772 of pool was left — and checkout
--    had allowed exactly that order. The Checker instead took the whole
--    ₦2,900,000 off the pool and reported nothing, which is the dash on the
--    screen.
--
--    The pool is now charged only for the part of this season's borrowing the
--    savings space could not absorb:
--        pool used = LEAST(season loans, GREATEST(0, −space))
--    A member whose space was already gone before they borrowed (so nothing
--    of this season's loans was covered by space) is unchanged, and so is one
--    who has borrowed nothing this season.
--
-- 2. A season with nothing left is a ₦0 answer, not a failed read. The
--    Checker only printed a figure when the function said ok, so a member
--    whose pool is genuinely spent saw a dash and thought the screen had
--    broken. The refusal now carries the figures it computed, and the Checker
--    prints ₦0 with its reason.
--
-- Everything else is the deployed definition unchanged: same locks, same
-- exposure year, same global-limit ordering, same pensioner ceiling, same
-- retiree rule, same savings number, same error strings.

CREATE OR REPLACE FUNCTION public.check_exhibition_exposure_atomic(p_member_id text, p_payment_option text, p_total_amount numeric, p_cycle_id integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
DECLARE
  v_member RECORD;
  v_year_start TIMESTAMPTZ;
  v_loan_exposure NUMERIC := 0;
  v_savings_exposure NUMERIC := 0;
  v_member_loans NUMERIC := 0;
  v_member_savings NUMERIC := 0;
  v_global_limit NUMERIC := 0;
  v_outstanding NUMERIC := 0;
  v_savings_base NUMERIC := 0;
  v_savings_eligible NUMERIC := 0;
  v_loan_eligible NUMERIC := 0;
  v_space NUMERIC := 0;
  v_cycle_loan_total NUMERIC := 0;
  v_ceiling NUMERIC := 0;
  v_grace NUMERIC := 0;
  v_policy RECORD;
  v_member_cat TEXT;
  v_group TEXT := 'active';
  v_cap_includes_interest BOOLEAN := TRUE;
  v_grade_category TEXT := 'Junior';
  -- What the loan room is made of (see the note at the top of the file).
  v_pool_label TEXT := '';
  v_pool_used NUMERIC := 0;
  v_p1_label TEXT := '';
  v_p1_amount NUMERIC := 0;
  v_p2_label TEXT := '';
  v_p2_amount NUMERIC := 0;
  v_p2_op TEXT := '+';
  v_p3_label TEXT := '';
  v_p3_amount NUMERIC := 0;
  v_p3_op TEXT := '+';
  v_parts jsonb := NULL;
  v_parts_sum NUMERIC := 0;
BEGIN
  -- Lock the member row
  SELECT member_id, savings, loans, global_limit, category, grade
  INTO v_member
  FROM members
  WHERE member_id = p_member_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Member not found');
  END IF;

  v_member_savings := COALESCE(v_member.savings, 0);
  v_member_loans := COALESCE(v_member.loans, 0);
  v_global_limit := COALESCE(v_member.global_limit, 0);

  -- Read the cycle's cap basis once. When interest is excluded, prior
  -- exhibition orders must be measured by their line (principal) amount;
  -- otherwise interest quietly consumes the member's cap.
  IF p_cycle_id IS NOT NULL THEN
    SELECT COALESCE(exh_loan_cap_include_interest, TRUE)
    INTO v_cap_includes_interest
    FROM exhibition_cycles
    WHERE id = p_cycle_id;
  END IF;
  v_cap_includes_interest := COALESCE(v_cap_includes_interest, TRUE);

  -- Cross-module exposure: this exhibition season's food orders plus this
  -- season's exhibition orders. Food counts only for the calendar year the
  -- exhibition runs in, keyed on the year of its distribution — food from an
  -- earlier distribution was already rolled into the member's loan balance, so
  -- counting it again would charge them twice for it.
  v_year_start := date_trunc('year', NOW());

  SELECT COALESCE(SUM(CASE WHEN payment_option = 'Loan' THEN total_amount ELSE 0 END), 0),
         COALESCE(SUM(CASE WHEN payment_option = 'Savings' THEN total_amount ELSE 0 END), 0)
  INTO v_loan_exposure, v_savings_exposure
  FROM (
    -- Food loan orders count by PRINCIPAL (their line amounts). Their stored
    -- total_amount carries the distribution interest, which must not eat
    -- exhibition room; the fallback covers orders with no lines.
    SELECT
      CASE WHEN o.payment_option::text = 'Loan'
        THEN COALESCE((SELECT SUM(ol.amount) FROM order_lines ol WHERE ol.order_id = o.order_id), o.total_amount)
        ELSE o.total_amount
      END AS total_amount,
      o.payment_option::text AS payment_option
    FROM orders o
    WHERE o.member_id = p_member_id
      AND o.status IN ('Pending', 'Posted', 'Delivered')
      AND COALESCE(
        -- The year of the distribution the food was delivered under. A 2025
        -- cycle order delivered in January is 2025 food even though the row
        -- was created in 2026; the cycle name carries the year when it has
        -- one, otherwise when the cycle was created.
        (
          SELECT COALESCE(
            NULLIF(substring(fc.name from '(?:19|20)[0-9]{2}'), '')::int,
            EXTRACT(YEAR FROM fc.created_at)::int
          )
          FROM cycles fc
          WHERE fc.id = o.cycle_id
        ),
        EXTRACT(YEAR FROM o.created_at)::int
      ) = COALESCE(
        (
          SELECT EXTRACT(YEAR FROM ec.starts_at)::int
          FROM exhibition_cycles ec
          WHERE ec.id = p_cycle_id
        ),
        EXTRACT(YEAR FROM NOW())::int
      )
    UNION ALL
    SELECT
      CASE WHEN v_cap_includes_interest THEN eo.total_amount
        ELSE COALESCE((SELECT SUM(eol.amount) FROM exhibition_order_lines eol WHERE eol.order_id = eo.id), eo.total_amount)
      END,
      eo.payment_option::text
    FROM exhibition_orders eo
    WHERE eo.member_id = p_member_id
      AND eo.status IN ('Pending', 'Approved', 'Delivered', 'Confirmed')
      AND eo.cycle_id = p_cycle_id
  ) combined;

  v_outstanding := v_member_loans + v_loan_exposure;
  v_savings_base := 0.5 * v_member_savings;
  v_savings_eligible := CASE WHEN v_outstanding > 0 THEN 0 ELSE GREATEST(0, v_savings_base - v_savings_exposure) END;

  -- Member group: P = pensioner, R = retiree (single-letter category codes),
  -- with full-word fallbacks for legacy rows.
  v_member_cat := LOWER(COALESCE(v_member.category, ''));
  IF LEFT(v_member_cat, 1) = 'p' OR v_member_cat LIKE '%pension%' THEN
    v_group := 'pensioner';
  ELSIF LEFT(v_member_cat, 1) = 'r' OR v_member_cat LIKE '%retire%' THEN
    v_group := 'retiree';
  ELSE
    v_group := 'active';
  END IF;

  -- min(savings × 5, global limit), less everything already taken. The order
  -- matters: the global limit is the member's ceiling on how much they may
  -- borrow, so it caps savings × 5 FIRST and the loans already on the file
  -- then come off that ceiling. Capping after the subtraction let a member
  -- with a big existing loan still see the whole limit as free room (E00071:
  -- 25,151,250 vs a 13,000,000 ceiling and 10,000,000 already borrowed read
  -- as 13,000,000 of room instead of 3,000,000).
  v_space := v_member_savings * 5;
  IF v_global_limit > 0 THEN
    v_space := LEAST(v_space, v_global_limit);
  END IF;
  v_space := v_space - v_outstanding;

  IF v_group = 'retiree' THEN
    -- Retirees never get the multiplier: strictly savings minus all loans.
    v_loan_eligible := GREATEST(0, v_member_savings - v_outstanding);
    v_p1_label := 'Savings';
    v_p1_amount := v_member_savings;
    v_p2_label := 'already on loan';
    v_p2_amount := v_outstanding;
    v_p2_op := '-';
  ELSE
    v_loan_eligible := GREATEST(0, v_space);
    -- Print the same ceiling the arithmetic used — the global limit when it is
    -- the smaller of it and savings × 5 — then subtract what is already on the
    -- file, so the composition always reconciles with the figure above it.
    IF v_global_limit > 0 AND v_member_savings * 5 > v_global_limit THEN
      v_p1_label := 'Global limit';
      v_p1_amount := v_global_limit;
    ELSE
      v_p1_label := 'Savings × 5';
      v_p1_amount := v_member_savings * 5;
    END IF;
    IF v_outstanding > 0 THEN
      v_p2_label := 'already on loan';
      v_p2_amount := v_outstanding;
      v_p2_op := '-';
    ELSE
      v_p2_label := '';
      v_p2_amount := 0;
    END IF;
  END IF;

  -- ── Season rules (inside the transaction, on the locked member row) ──
  IF p_cycle_id IS NOT NULL AND p_payment_option = 'Loan' THEN
    BEGIN
      SELECT
        exh_loan_eligible_amount_cap_pensioner,
        exh_loan_grace_amount_cap_pensioner,
        exh_no_space_junior,
        exh_no_space_senior,
        exh_no_space_executive
      INTO v_policy
      FROM exhibition_cycles
      WHERE id = p_cycle_id;

      IF FOUND THEN
        -- Exhibition loans already taken this season.
        SELECT COALESCE(SUM(
          CASE WHEN v_cap_includes_interest THEN eo.total_amount
            ELSE COALESCE((SELECT SUM(eol.amount) FROM exhibition_order_lines eol WHERE eol.order_id = eo.id), eo.total_amount)
          END
        ), 0)
        INTO v_cycle_loan_total
        FROM exhibition_orders eo
        WHERE eo.member_id = p_member_id
          AND eo.payment_option = 'Loan'
          AND eo.cycle_id = p_cycle_id
          AND eo.status IN ('Pending', 'Approved', 'Delivered', 'Confirmed');

        IF v_group = 'retiree' THEN
          -- No grace, no ceiling: savings minus everything.
          v_loan_eligible := GREATEST(0, v_member_savings - v_outstanding);
          v_p1_label := 'Loan Space';
          v_p1_amount := v_member_savings;
          v_p2_label := 'already on loan';
          v_p2_amount := v_outstanding;
          v_p2_op := '-';
        ELSIF v_group = 'pensioner' THEN
          v_ceiling := GREATEST(0, TRUNC(COALESCE(v_policy.exh_loan_eligible_amount_cap_pensioner, 0)));
          IF v_space > 0 THEN
            -- Pensioner grace rides on top of space too; the pensioner
            -- ceiling stays the absolute cap for the season.
            v_grace := GREATEST(0, TRUNC(COALESCE(v_policy.exh_loan_grace_amount_cap_pensioner, 0)));
            v_loan_eligible := v_space + v_grace;
            -- Space already carries "ceiling − already on loan"; the grace
            -- continues that composition rather than replacing it.
            IF v_p2_label = 'already on loan' THEN
              v_p3_label := 'Pensioner grace';
              v_p3_amount := v_grace;
              v_p3_op := '+';
            ELSE
              v_p2_label := 'Pensioner grace';
              v_p2_amount := v_grace;
              v_p2_op := '+';
            END IF;
            IF v_ceiling > 0 THEN
              v_loan_eligible := LEAST(v_loan_eligible, GREATEST(0, v_ceiling - v_cycle_loan_total));
              IF v_loan_eligible < v_space + v_grace THEN
                -- The season ceiling, not the grace, is what is left.
                v_p1_label := 'Grace from MC';
                v_p1_amount := v_ceiling;
                v_p2_label := 'borrowed this season';
                v_p2_amount := v_cycle_loan_total;
                v_p2_op := '-';
                v_p3_label := '';
                v_p3_amount := 0;
              END IF;
            END IF;
          ELSE
            -- No savings space: the pensioner grace amount is the pool, and it
            -- decrements with whatever has already been borrowed this season.
            v_grace := GREATEST(0, TRUNC(COALESCE(v_policy.exh_loan_grace_amount_cap_pensioner, 0)));
            v_loan_eligible := GREATEST(0, v_grace - v_cycle_loan_total);
            -- No room from savings × 5 − loans: print the zero, so the desk
            -- knows the grace is all that is left rather than a line missing.
            v_p1_label := 'Loan Space';
            v_p1_amount := 0;
            v_p2_label := 'Pensioner grace';
            v_p2_amount := v_grace;
            v_p2_op := '+';
            v_p3_label := 'borrowed this season';
            v_p3_amount := v_cycle_loan_total;
            v_p3_op := '-';
          END IF;
        ELSE
          -- The grade pool is the season's facility, not a last resort: it
          -- rides on top of savings space, so a member with ₦1 of space is
          -- never worse off than one with none.
          SELECT COALESCE(g.category, 'Junior')
          INTO v_grade_category
          FROM grade_limits g
          WHERE LOWER(g.grade) = LOWER(COALESCE(v_member.grade, ''))
          LIMIT 1;

          IF LOWER(COALESCE(v_grade_category, 'Junior')) = 'executive' THEN
            v_grace := GREATEST(0, TRUNC(COALESCE(v_policy.exh_no_space_executive, 0)));
          ELSIF LOWER(COALESCE(v_grade_category, 'Junior')) = 'senior' THEN
            v_grace := GREATEST(0, TRUNC(COALESCE(v_policy.exh_no_space_senior, 0)));
          ELSE
            v_grace := GREATEST(0, TRUNC(COALESCE(v_policy.exh_no_space_junior, 0)));
          END IF;
          -- Whatever the grade pool is called in the policy, the desk sees it
          -- as grace from the MC.
          v_pool_label := 'Grace from MC';

          IF v_space > 0 THEN
            -- Space already nets out this season's usage, so the pool rides flat.
            v_loan_eligible := v_space + v_grace;
            -- The ceiling and the loans already taken stay visible under the
            -- space, so "Global limit 13,000,000 − already on loan 10,000,000
            -- + Grace from MC 2,000,000" adds up to the 5,000,000 shown.
            IF v_p2_label = 'already on loan' THEN
              v_p3_label := v_pool_label;
              v_p3_amount := v_grace;
              v_p3_op := '+';
            ELSE
              v_p2_label := v_pool_label;
              v_p2_amount := v_grace;
              v_p2_op := '+';
            END IF;
          ELSE
            -- No savings room left. Charge the pool only for the part of this
            -- season's borrowing that savings could not cover: the rest of it
            -- came out of the space that has now run out, and taking it off
            -- the pool as well charged the member twice for one order (A22973
            -- borrowed ₦2,900,000 after ₦1,501,772 of space, and ₦601,772 of
            -- pool was left — the screen said nothing was).
            v_pool_used := LEAST(v_cycle_loan_total, GREATEST(0, -v_space));
            v_loan_eligible := GREATEST(0, v_grace - v_pool_used);
            v_p1_label := 'Loan Space';
            v_p1_amount := 0;
            v_p2_label := v_pool_label;
            v_p2_amount := v_grace;
            v_p2_op := '+';
            v_p3_label := 'borrowed above savings × 5';
            v_p3_amount := v_pool_used;
            v_p3_op := '-';
          END IF;
        END IF;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      -- Column missing or other schema issue — skip season enforcement.
      NULL;
    END;
  END IF;

  -- Publish the composition only when it reconciles with the number above.
  -- Worked out before the limit checks so a refusal can still carry it.
  IF v_p1_label <> '' THEN
    v_parts_sum := v_p1_amount;
    IF v_p2_label <> '' THEN
      IF v_p2_op = '-' THEN
        v_parts_sum := v_parts_sum - v_p2_amount;
      ELSE
        v_parts_sum := v_parts_sum + v_p2_amount;
      END IF;
    END IF;
    IF v_p3_label <> '' THEN
      IF v_p3_op = '-' THEN
        v_parts_sum := v_parts_sum - v_p3_amount;
      ELSE
        v_parts_sum := v_parts_sum + v_p3_amount;
      END IF;
    END IF;
    IF ABS(v_parts_sum - v_loan_eligible) < 1 THEN
      v_parts := jsonb_build_array(
        jsonb_build_object('label', v_p1_label, 'amount', v_p1_amount)
      );
      IF v_p2_label <> '' THEN
        v_parts := v_parts || jsonb_build_array(
          jsonb_build_object('label', v_p2_label, 'amount', v_p2_amount, 'op', v_p2_op)
        );
      END IF;
      IF v_p3_label <> '' THEN
        v_parts := v_parts || jsonb_build_array(
          jsonb_build_object('label', v_p3_label, 'amount', v_p3_amount, 'op', v_p3_op)
        );
      END IF;
    END IF;
  END IF;

  -- Enforce general limits
  IF p_payment_option = 'Savings' THEN
    IF v_savings_eligible <= 0 THEN
      RETURN jsonb_build_object('ok', false, 'error', 'Savings option is not available for this member.');
    END IF;
    IF p_total_amount > v_savings_eligible THEN
      RETURN jsonb_build_object('ok', false, 'error',
        format('Total exceeds your Savings limit (%s).', to_char(v_savings_eligible, 'FM999,999,999')));
    END IF;
  ELSIF p_payment_option = 'Loan' THEN
    IF v_loan_eligible <= 0 THEN
      -- "Not available" is a figure (₦0), not a failed read: hand back the
      -- numbers this run computed, so the desk prints 0 instead of a dash and
      -- the note still says which line ran out.
      RETURN jsonb_build_object(
        'ok', false,
        'error', 'Loan option is not available for this member.',
        'savingsEligible', v_savings_eligible,
        'loanEligible', GREATEST(0, v_loan_eligible),
        'outstandingLoansTotal', v_outstanding,
        'savingsExposure', v_savings_exposure,
        'loanExposure', v_loan_exposure,
        'memberGroup', v_group,
        'loanSpaceParts', v_parts
      );
    END IF;
    IF p_total_amount > v_loan_eligible THEN
      RETURN jsonb_build_object('ok', false, 'error',
        format('Total %s exceeds Loan available %s',
          to_char(p_total_amount, 'FM999,999,999'), to_char(v_loan_eligible, 'FM999,999,999')));
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'savingsEligible', v_savings_eligible,
    'loanEligible', v_loan_eligible,
    'outstandingLoansTotal', v_outstanding,
    'savingsExposure', v_savings_exposure,
    'loanExposure', v_loan_exposure,
    'memberGroup', v_group,
    'loanSpaceParts', v_parts
  );
END;
$function$;

NOTIFY pgrst, 'reload schema';
