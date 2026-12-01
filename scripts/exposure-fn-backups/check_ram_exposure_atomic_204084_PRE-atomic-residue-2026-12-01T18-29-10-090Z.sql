CREATE OR REPLACE FUNCTION public.check_ram_exposure_atomic(p_member_id text, p_payment_option text, p_principal_amount numeric, p_cycle_id integer DEFAULT NULL::integer, p_qty integer DEFAULT 1)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
DECLARE
  v_member RECORD;
  v_ram_statuses TEXT[] := ARRAY['Pending', 'Approved'];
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
  v_loan_eligible NUMERIC := 0;
  -- Cycle quantity-cap enforcement
  v_eligible_qty_cap INTEGER := 0;
  v_grace_qty_cap INTEGER := 0;
  v_cycle_loan_qty INTEGER := 0;
  v_member_grade TEXT;
  v_group TEXT;
  v_cycle_policy RECORD;
BEGIN
  -- Lock the member row
  SELECT member_id, savings, loans, global_limit, grade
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

  -- RAM-only exposure (Pending + Approved)
  SELECT COALESCE(SUM(CASE WHEN payment_option = 'Loan' THEN principal_amount ELSE 0 END), 0),
         COALESCE(SUM(CASE WHEN payment_option = 'Savings' THEN principal_amount ELSE 0 END), 0)
  INTO v_loan_exposure, v_savings_exposure
  FROM ram_orders
  WHERE member_id = p_member_id
    AND status IN ('Pending', 'Approved')
    AND (p_cycle_id IS NULL OR ram_cycle_id = p_cycle_id);

  -- Compute limits
  v_outstanding := v_member_loans + v_loan_exposure;
  v_savings_base := 0.5 * v_member_savings;
  v_savings_eligible := CASE WHEN v_outstanding > 0 THEN 0 ELSE GREATEST(0, v_savings_base - v_savings_exposure) END;

  v_raw_loan_limit := v_member_savings * 5;
  v_effective_limit := LEAST(v_raw_loan_limit, v_global_limit);
  v_loan_eligible := GREATEST(0, v_effective_limit - v_outstanding);

  -- ── RAM cycle quantity-cap enforcement ──────────────────────────
  IF p_cycle_id IS NOT NULL AND p_payment_option = 'Loan' THEN
    BEGIN
      v_member_grade := LOWER(COALESCE(v_member.grade, ''));
      IF v_member_grade LIKE '%pensioner%' THEN
        v_group := 'pensioner';
      ELSIF v_member_grade LIKE '%retiree%' THEN
        v_group := 'retiree';
      ELSE
        v_group := 'active';
      END IF;

      -- Try explicit per-category columns first (newer schema)
      IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'ram_cycles' AND column_name = 'eligible_loan_qty_active'
      ) THEN
        SELECT
          eligible_loan_qty_pensioner, eligible_loan_qty_retiree, eligible_loan_qty_active,
          grace_loan_qty_pensioner, grace_loan_qty_retiree, grace_loan_qty_active
        INTO v_cycle_policy
        FROM ram_cycles
        WHERE id = p_cycle_id;

        IF FOUND THEN
          IF v_group = 'pensioner' THEN
            v_eligible_qty_cap := GREATEST(0, TRUNC(COALESCE(v_cycle_policy.eligible_loan_qty_pensioner, 0)));
            v_grace_qty_cap := GREATEST(0, TRUNC(COALESCE(v_cycle_policy.grace_loan_qty_pensioner, 0)));
          ELSIF v_group = 'retiree' THEN
            v_eligible_qty_cap := GREATEST(0, TRUNC(COALESCE(v_cycle_policy.eligible_loan_qty_retiree, 0)));
            v_grace_qty_cap := GREATEST(0, TRUNC(COALESCE(v_cycle_policy.grace_loan_qty_retiree, 0)));
          ELSE
            v_eligible_qty_cap := GREATEST(0, TRUNC(COALESCE(v_cycle_policy.eligible_loan_qty_active, 0)));
            v_grace_qty_cap := GREATEST(0, TRUNC(COALESCE(v_cycle_policy.grace_loan_qty_active, 0)));
          END IF;
        END IF;
      ELSE
        -- Legacy schema: loan_qty_cap_pensioner, loan_qty_cap_other, loan_grace_qty
        IF EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_name = 'ram_cycles' AND column_name = 'loan_qty_cap_pensioner'
        ) THEN
          SELECT loan_qty_cap_pensioner, loan_qty_cap_other, loan_grace_qty
          INTO v_cycle_policy
          FROM ram_cycles
          WHERE id = p_cycle_id;

          IF FOUND THEN
            IF v_group = 'pensioner' THEN
              v_eligible_qty_cap := GREATEST(0, TRUNC(COALESCE(v_cycle_policy.loan_qty_cap_pensioner, 0)));
            ELSE
              v_eligible_qty_cap := GREATEST(0, TRUNC(COALESCE(v_cycle_policy.loan_qty_cap_other, 0)));
            END IF;
            v_grace_qty_cap := GREATEST(0, TRUNC(COALESCE(v_cycle_policy.loan_grace_qty, 0)));
          END IF;
        END IF;
      END IF;

      -- Cumulative loan quantity for this cycle (inside the lock)
      IF v_eligible_qty_cap > 0 OR v_grace_qty_cap > 0 THEN
        SELECT COALESCE(SUM(qty), 0)
        INTO v_cycle_loan_qty
        FROM ram_orders
        WHERE member_id = p_member_id
          AND payment_option = 'Loan'
          AND ram_cycle_id = p_cycle_id
          AND status IN ('Pending', 'Approved');
      END IF;

      -- Enforce quantity cap
      IF v_eligible_qty_cap > 0 AND (v_cycle_loan_qty + p_qty) > v_eligible_qty_cap THEN
        -- Exceeds eligible cap — check grace fallback
        IF v_grace_qty_cap <= 0 OR (v_cycle_loan_qty + p_qty) > v_grace_qty_cap THEN
          RETURN jsonb_build_object(
            'ok', false,
            'error', format(
              'RAM cycle loan limit of %s items exceeded. You already have %s in this cycle; adding %s would exceed the limit.',
              v_eligible_qty_cap,
              v_cycle_loan_qty,
              p_qty
            )
          );
        END IF;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      NULL;
    END;
  END IF;

  -- Enforce general limits
  IF p_payment_option = 'Savings' THEN
    IF v_savings_eligible <= 0 THEN
      RETURN jsonb_build_object('ok', false, 'error', 'Savings option not available for this member');
    END IF;
    IF p_principal_amount > v_savings_eligible THEN
      RETURN jsonb_build_object('ok', false, 'error',
        format('Total %s exceeds Savings limit %s',
          to_char(p_principal_amount, 'FM999,999,999'), to_char(v_savings_eligible, 'FM999,999,999')));
    END IF;
  ELSIF p_payment_option = 'Loan' THEN
    IF v_loan_eligible <= 0 THEN
      RETURN jsonb_build_object('ok', false, 'error', 'Loan option not available for this member');
    END IF;
    IF p_principal_amount > v_loan_eligible THEN
      RETURN jsonb_build_object('ok', false, 'error',
        format('Total %s exceeds Loan limit %s',
          to_char(p_principal_amount, 'FM999,999,999'), to_char(v_loan_eligible, 'FM999,999,999')));
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'savingsEligible', v_savings_eligible,
    'loanEligible', v_loan_eligible,
    'outstandingLoansTotal', v_outstanding,
    'savingsExposure', v_savings_exposure,
    'loanExposure', v_loan_exposure
  );
END;
$function$
