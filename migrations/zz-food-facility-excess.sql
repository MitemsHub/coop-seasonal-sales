-- migrations/zz-food-facility-excess.sql
--
-- Charge the food facility pool only for borrowing above savings × 5.
--
-- ORDERING: this is the last file that DEFINES create_food_order_atomic, but
-- not the last word on it. Every definition is a CREATE OR REPLACE, so the last
-- writer wins; the `zz-` prefix is that ordering, not a version.
--
-- The savings check below still reads "v_outstanding > 0", which treats a
-- sub-naira interest residue as a loan — the bug fixed in
-- migrations/zzz-atomic-order-loan-residue-tolerance.sql. That file sorts after
-- this one and clamps every live definition, so a replay ends correct; keep any
-- further change to this function in a file that sorts after the clamp, or the
-- clamp is silently undone (lib/atomicMigrationOrder.test.js enforces this).
--
-- The pool used to be charged the season's WHOLE food borrowing as soon as
-- savings × 5 ran out, even though part of that borrowing came out of the
-- savings space before it ran out. The same member was then charged twice for
-- one order: once by the space it consumed, and again by the pool. This is the
-- fault fixed in check_exhibition_exposure_atomic (zz-exhibition-exposure-
-- facility.sql, A22973), and food is now on the same rule:
--
--     excess   = GREATEST(0, outstanding − savings × 5)   (= −v_raw_loan_limit)
--     pool used = LEAST(cycle loan total, excess)
--     pool left = GREATEST(0, grace cap − pool used)
--
-- Retirees keep their own multiplier — the excess is measured against savings,
-- not savings × 5 — because v_raw_loan_limit already carries that rule.
-- Everything else in the function is unchanged.

CREATE OR REPLACE FUNCTION public.create_food_order_atomic(p_member_id text, p_member_name text, p_member_category text, p_branch_id integer, p_delivery_branch_id integer, p_department_id integer, p_payment_option text, p_total_amount numeric, p_cycle_id integer, p_lines jsonb, p_grace_used boolean DEFAULT false, p_cap_amount numeric DEFAULT NULL::numeric)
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
  v_raw_loan_limit NUMERIC := 0;
  v_effective_limit NUMERIC := 0;
  v_base_eligible NUMERIC := 0;
  v_loan_eligible NUMERIC := 0;
  v_order RECORD;
  v_line JSONB;
  v_inserted_lines INTEGER;
  -- Cycle-cap enforcement variables
  v_cycle_loan_cap NUMERIC := 0;
  v_cycle_grace_cap NUMERIC := 0;
  v_grace_component NUMERIC := 0; -- pool remaining this cycle (see formula)
  v_pool_used NUMERIC := 0;       -- the part of this cycle's borrowing the pool pays for
  v_cycle_loan_total NUMERIC := 0;
  v_cumulative_cap_amount NUMERIC := 0;
  v_eligible_fallback NUMERIC := 0;
  v_grace_fallback NUMERIC := 0;
  v_policy RECORD;
  v_member_category_lower TEXT;
  v_group TEXT;
  -- The amount compared against the cap. Falls back to p_total_amount for
  -- legacy callers that don't pass p_cap_amount.
  v_cap_compare NUMERIC := 0;
BEGIN
  -- Lock the member row to prevent concurrent exposure checks
  SELECT member_id, savings, loans, global_limit, category
  INTO v_member
  FROM members
  WHERE member_id = p_member_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Member not found');
  END IF;

  -- Resolve the member group from the category code BEFORE computing
  -- limits. Categories are single-letter codes: A = Active, P = Pensioner,
  -- R = Retiree. LIKE fallbacks keep legacy full-word categories working.
  -- (Previously this mapping only ran inside the cycle-cap block and never
  -- matched the letter codes, so every member used the "active" caps.)
  v_member_category_lower := LOWER(COALESCE(v_member.category, ''));
  IF LEFT(v_member_category_lower, 1) = 'p' OR v_member_category_lower LIKE '%pension%' THEN
    v_group := 'pensioner';
  ELSIF LEFT(v_member_category_lower, 1) = 'r' OR v_member_category_lower LIKE '%retire%' THEN
    v_group := 'retiree';
  ELSE
    v_group := 'active';
  END IF;

  v_member_savings := COALESCE(v_member.savings, 0);
  v_member_loans := COALESCE(v_member.loans, 0);
  v_global_limit := COALESCE(v_member.global_limit, 0);

  -- Calculate cross-module exposure (Food + Exhibition) for the season's year
  v_year_start := date_trunc('year', NOW());

  SELECT COALESCE(SUM(CASE WHEN payment_option = 'Loan' THEN total_amount ELSE 0 END), 0),
         COALESCE(SUM(CASE WHEN payment_option = 'Savings' THEN total_amount ELSE 0 END), 0)
  INTO v_loan_exposure, v_savings_exposure
  FROM (
    SELECT
      -- A food loan is already carried on the member's balance at goods value,
      -- so the room it consumed is the principal (line amounts), not the
      -- repayable total that carries distribution interest.
      CASE WHEN o.payment_option::text = 'Loan'
        THEN COALESCE(
          (SELECT SUM(ol.amount) FROM order_lines ol WHERE ol.order_id = o.order_id),
          o.total_amount
        )
        ELSE o.total_amount
      END AS total_amount,
      o.payment_option::text AS payment_option
    FROM orders o
    WHERE o.member_id = p_member_id
      AND o.status IN ('Pending', 'Posted', 'Delivered')
      -- Food counts for the year of its DISTRIBUTION, not the year the row was
      -- written: a 2025 cycle delivered in January is 2025 food, and that loan
      -- is already on the member's balance. A created-at window counted it a
      -- second time and blocked food the member could actually afford.
      -- The same rule as check_exhibition_exposure_atomic and the Checker.
      AND COALESCE(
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
          WHERE ec.status = 'active'
          LIMIT 1
        ),
        EXTRACT(YEAR FROM NOW())::int
      )
    UNION ALL
    -- Exhibition orders on the same basis as check_exhibition_exposure_atomic:
    -- the season's own cycle, and the cycle's include-interest setting decides
    -- whether the repayable total or the goods principal consumed the room.
    SELECT
      CASE WHEN COALESCE(
             (SELECT ec2.exh_loan_cap_include_interest FROM exhibition_cycles ec2 WHERE ec2.id = eo.cycle_id),
             TRUE)
           THEN eo.total_amount
           ELSE COALESCE((SELECT SUM(eol.amount) FROM exhibition_order_lines eol WHERE eol.order_id = eo.id), eo.total_amount)
      END AS total_amount,
      eo.payment_option::text AS payment_option
    FROM exhibition_orders eo
    WHERE eo.member_id = p_member_id
      AND eo.status IN ('Pending', 'Approved', 'Delivered', 'Confirmed')
      AND (
        eo.cycle_id IN (SELECT id FROM exhibition_cycles WHERE status = 'active')
        OR (
          NOT EXISTS (SELECT 1 FROM exhibition_cycles WHERE status = 'active')
          AND date_trunc('year', COALESCE(
            (SELECT ec3.starts_at FROM exhibition_cycles ec3 WHERE ec3.id = eo.cycle_id),
            NOW()
          )) = date_trunc('year', NOW())
        )
      )
  ) combined;

  -- Compute limits (mirrors /api/orders/route.js logic)
  v_outstanding := v_member_loans + v_loan_exposure;
  v_savings_base := 0.5 * v_member_savings;
  v_savings_eligible := CASE WHEN v_outstanding > 0 THEN 0 ELSE GREATEST(0, v_savings_base - v_savings_exposure) END;

  -- Loan eligibility: base from savings, no hardcoded facility or cap.
  -- RETIREE RULE: retirees (category R) may borrow at most their savings
  -- balance — never 5× savings — mirroring the RAM module and /api/orders.
  IF v_group = 'retiree' THEN
    v_raw_loan_limit := v_member_savings - v_outstanding;
  ELSE
    v_raw_loan_limit := v_member_savings * 5 - v_outstanding;
  END IF;
  v_effective_limit := CASE WHEN v_global_limit > 0 THEN LEAST(v_raw_loan_limit, v_global_limit) ELSE v_raw_loan_limit END;
  v_base_eligible := GREATEST(0, v_effective_limit);
  -- loanEligible will be set by cycle-cap enforcement below
  v_loan_eligible := v_base_eligible;

  -- The amount that must fit under the loan cap / loanEligible:
  -- caller-supplied (cap-aware) when present, else legacy total-with-interest.
  v_cap_compare := COALESCE(p_cap_amount, p_total_amount);

  -- ── Cycle-cap enforcement (inside the transaction) ──────────────
  IF p_cycle_id IS NOT NULL AND p_payment_option = 'Loan' THEN
    BEGIN
      SELECT
        food_loan_eligible_amount_cap,
        food_loan_eligible_amount_cap_pensioner,
        food_loan_eligible_amount_cap_retiree,
        food_loan_eligible_amount_cap_active,
        food_loan_grace_amount_cap,
        food_loan_grace_amount_cap_pensioner,
        food_loan_grace_amount_cap_retiree,
        food_loan_grace_amount_cap_active
      INTO v_policy
      FROM cycles
      WHERE id = p_cycle_id;

      IF FOUND THEN
        -- v_group was already resolved from the category code above.

        -- Fallback (legacy single-column cap)
        v_eligible_fallback := GREATEST(0, TRUNC(COALESCE(v_policy.food_loan_eligible_amount_cap, 0)));
        v_grace_fallback    := GREATEST(0, TRUNC(COALESCE(v_policy.food_loan_grace_amount_cap, 0)));

        -- Per-category eligible cap
        IF v_group = 'pensioner' THEN
          v_cycle_loan_cap := GREATEST(0, TRUNC(COALESCE(v_policy.food_loan_eligible_amount_cap_pensioner, 0)));
          v_cycle_grace_cap := GREATEST(0, TRUNC(COALESCE(v_policy.food_loan_grace_amount_cap_pensioner, 0)));
        ELSIF v_group = 'retiree' THEN
          v_cycle_loan_cap := GREATEST(0, TRUNC(COALESCE(v_policy.food_loan_eligible_amount_cap_retiree, 0)));
          v_cycle_grace_cap := GREATEST(0, TRUNC(COALESCE(v_policy.food_loan_grace_amount_cap_retiree, 0)));
        ELSE
          v_cycle_loan_cap := GREATEST(0, TRUNC(COALESCE(v_policy.food_loan_eligible_amount_cap_active, 0)));
          v_cycle_grace_cap := GREATEST(0, TRUNC(COALESCE(v_policy.food_loan_grace_amount_cap_active, 0)));
        END IF;

        -- Use fallback if per-category cap is 0
        IF v_cycle_loan_cap = 0 THEN v_cycle_loan_cap := v_eligible_fallback; END IF;
        IF v_cycle_grace_cap = 0 THEN v_cycle_grace_cap := v_grace_fallback; END IF;

        -- Query cumulative loan total for THIS cycle (inside the lock)
        IF v_cycle_loan_cap > 0 OR v_cycle_grace_cap > 0 THEN
          SELECT COALESCE(SUM(total_amount), 0)
          INTO v_cycle_loan_total
          FROM orders
          WHERE member_id = p_member_id
            AND payment_option = 'Loan'
            AND cycle_id = p_cycle_id
            AND status IN ('Pending', 'Posted', 'Delivered');
        END IF;

        -- Apply facility pool + ceiling formula.
        -- facility (graceLoanCap) is ADDED to baseEligible for all members.
        -- eligible cap is the absolute ceiling.
        -- Facility pool: while savings still support borrowing (base > 0) the
        -- base already nets out this cycle's usage through exposure, so the
        -- pool rides flat. Once the space is gone (base = 0) the pool is the
        -- remaining room — but it is charged only for the borrowing the
        -- savings space could not absorb. Taking the whole cycle total off
        -- the pool charged the member twice for the same order: once through
        -- the space it used up, and again through the pool.
        --   excess = outstanding − savings × 5 = −v_raw_loan_limit
        -- v_raw_loan_limit already carries the retiree rule (savings, not 5×).
        IF v_base_eligible > 0 THEN
          v_grace_component := v_cycle_grace_cap;
        ELSE
          v_pool_used := LEAST(v_cycle_loan_total, GREATEST(0, -v_raw_loan_limit));
          v_grace_component := GREATEST(0, v_cycle_grace_cap - v_pool_used);
        END IF;

        IF v_cycle_loan_cap > 0 THEN
          v_loan_eligible := LEAST(v_base_eligible + v_grace_component, GREATEST(0, v_cycle_loan_cap - v_cycle_loan_total));
        ELSE
          v_loan_eligible := v_base_eligible + v_grace_component;
        END IF;

        -- Enforce ceiling — against the CAP-AWARE amount (principal when the
        -- cycle says "interest excluded from cap"), not the repaid total.
        v_cumulative_cap_amount := v_cycle_loan_total + v_cap_compare;

        IF v_cycle_loan_cap > 0 AND v_cumulative_cap_amount > v_cycle_loan_cap THEN
          RETURN jsonb_build_object(
            'ok', false,
            'error', format(
              'Cycle loan limit of %s exceeded. You already have %s in this cycle; adding %s would exceed the limit.',
              to_char(v_cycle_loan_cap, 'FM999,999,999'),
              to_char(v_cycle_loan_total, 'FM999,999,999'),
              to_char(v_cap_compare, 'FM999,999,999')
            )
          );
        END IF;

        -- (Old once-per-cycle facility guard removed: the facility pool now
        -- decrements by this cycle's loan orders above, so exceeding it is
        -- caught by the amount check below with the real remaining figure.)
      END IF;
    EXCEPTION WHEN OTHERS THEN
      -- Column missing or other schema issue — skip cycle cap enforcement.
      NULL;
    END;
  END IF;

  -- Enforce general limits
  IF p_payment_option = 'Savings' THEN
    IF v_outstanding > 0 THEN
      RETURN jsonb_build_object('ok', false, 'error', 'Savings not allowed while loans outstanding');
    END IF;
    IF p_total_amount > v_savings_eligible THEN
      RETURN jsonb_build_object('ok', false, 'error',
        format('Total %s exceeds Savings available %s',
          to_char(p_total_amount, 'FM999,999,999'), to_char(v_savings_eligible, 'FM999,999,999')));
    END IF;
  ELSIF p_payment_option = 'Loan' THEN
    IF v_cap_compare > v_loan_eligible THEN
      RETURN jsonb_build_object('ok', false, 'error',
        format('Total %s exceeds Loan available %s',
          to_char(v_cap_compare, 'FM999,999,999'), to_char(v_loan_eligible, 'FM999,999,999')));
    END IF;
  ELSIF p_payment_option != 'Cash' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Invalid payment option');
  END IF;

  -- Insert order — order_id comes from the BIGINT serial default; the
  -- previous TEXT 'F...-md5' id could not be stored in the bigint column.
  INSERT INTO orders (
    member_id, member_name_snapshot, member_category_snapshot,
    branch_id, delivery_branch_id, department_id,
    payment_option, total_amount, status, cycle_id, food_loan_grace_used
  ) VALUES (
    p_member_id, p_member_name, p_member_category,
    p_branch_id, p_delivery_branch_id, p_department_id,
    p_payment_option::payment_option, p_total_amount, 'Pending', p_cycle_id, p_grace_used
  )
  RETURNING * INTO v_order;

  -- Insert order lines
  INSERT INTO order_lines (order_id, item_id, branch_item_price_id, unit_price, qty, amount)
  SELECT v_order.order_id, (line->>'item_id')::INTEGER, (line->>'branch_item_price_id')::INTEGER,
         (line->>'unit_price')::NUMERIC, (line->>'qty')::INTEGER, (line->>'amount')::NUMERIC
  FROM jsonb_array_elements(p_lines) AS line;

  GET DIAGNOSTICS v_inserted_lines = ROW_COUNT;

  RETURN jsonb_build_object(
    'ok', true,
    'order_id', v_order.order_id,
    'total', p_total_amount,
    'inserted_lines', v_inserted_lines,
    'eligibility', jsonb_build_object(
      'savingsEligible', v_savings_eligible,
      'loanEligible', v_loan_eligible
    )
  );
END;
$function$
