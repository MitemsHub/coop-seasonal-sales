// app/api/orders/route.js
import { NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { csrfGuard } from '@/lib/csrf'
import { resolveMemberScope } from '@/lib/memberScope'
import { getCrossModuleExposure } from '@/lib/crossModuleExposure'
import { facilityAvailable } from '@/lib/foodLoanMath'
import { memberLoanEligibility } from '@/lib/memberLoanEligibility'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET() {
  return NextResponse.json({ ok: true, message: 'orders API alive' })
}

export async function POST(req) {
  const csrfResponse = csrfGuard(req)
  if (csrfResponse) return csrfResponse
  try {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL
    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY
    const supabase = createClient(url, serviceKey)

    const hasColumn = async (table, column) => {
      const { error } = await supabase.from(table).select(column).limit(1)
      return !error
    }
    
    const body = (await req.json().catch(() => ({}))) || {}
    const { deliveryBranchCode, departmentName, paymentOption, lines } = body

    // The order belongs to the signed-in member. Only an admin may place one
    // for another member (the assisted/admin cart sends memberId); a member's
    // memberId in the body is ignored.
    const scope = await resolveMemberScope(req, body.memberId, { allow: ['member', 'admin'] })
    if (!scope.ok) return scope.response
    const memberId = scope.memberId

    if (!memberId || !deliveryBranchCode || !departmentName || !paymentOption || !Array.isArray(lines) || lines.length === 0) {
      return NextResponse.json({ ok: false, error: 'Missing required fields' }, { status: 400 })
    }

    // The admin desk names the cycle it is filling (the desk offers the cycle
    // list, newest first). A member always orders in the active cycle — a
    // cycle id in a member's body is ignored, like memberId above.
    const requestedCycleId = Number(body.cycleId)
    const cycleChosenByAdmin =
      scope.role === 'admin' && Number.isInteger(requestedCycleId) && requestedCycleId > 0

    let activeCycle = null
    if (cycleChosenByAdmin) {
      const { data: chosenCycle, error: chosenErr } = await supabase
        .from('cycles')
        .select('id, code, name, starts_at, ends_at')
        .eq('id', requestedCycleId)
        .maybeSingle()
      if (chosenErr) return NextResponse.json({ ok: false, error: chosenErr.message }, { status: 500 })
      if (!chosenCycle?.id) return NextResponse.json({ ok: false, error: 'That cycle does not exist' }, { status: 400 })
      activeCycle = chosenCycle
    } else {
      const { data: active, error: cycleErr } = await supabase
        .from('cycles')
        .select('id, code, name, starts_at, ends_at')
        .eq('is_active', true)
        .maybeSingle()
      if (cycleErr) return NextResponse.json({ ok: false, error: cycleErr.message }, { status: 500 })
      if (!active?.id) return NextResponse.json({ ok: false, error: 'No active cycle found' }, { status: 400 })
      activeCycle = active
    }

    // Reject orders outside the cycle date window. An admin who picked the
    // cycle on purpose skips this: recording a late order in a closed season
    // is the desk's job, and the picker shows the closed cycle as closed.
    const now = Date.now()
    if (!cycleChosenByAdmin) {
      if (activeCycle.starts_at && new Date(activeCycle.starts_at).getTime() > now) {
        return NextResponse.json({ ok: false, error: 'This cycle has not started yet. Orders open on ' + new Date(activeCycle.starts_at).toLocaleDateString() }, { status: 400 })
      }
      if (activeCycle.ends_at && new Date(activeCycle.ends_at).getTime() <= now) {
        return NextResponse.json({ ok: false, error: 'This cycle has ended. Please wait for the next cycle to open.' }, { status: 400 })
      }
    }

    const [ordersHasCycle, pricesHasCycle, markupsHasCycle] = await Promise.all([
      hasColumn('orders', 'cycle_id'),
      hasColumn('branch_item_prices', 'cycle_id'),
      hasColumn('branch_item_markups', 'cycle_id'),
    ])

    const cyclesHasFoodPolicy = await hasColumn('cycles', 'food_loan_eligible_amount_cap').catch(() => false)
    const cyclesHasFoodPolicyV2 = await hasColumn('cycles', 'food_loan_eligible_amount_cap_pensioner').catch(() => false)
    const cyclesHasFoodInterestRate = await hasColumn('cycles', 'food_loan_interest_rate_pct').catch(() => false)
    const ordersHasFoodGraceFlag = await hasColumn('orders', 'food_loan_grace_used').catch(() => false)

    // Member (home branch + balances)
    const { data: member, error: mErr } = await supabase
      .from('members')
      .select('member_id, full_name, category, savings, loans, global_limit, branch_id, portal_enabled')
      .eq('member_id', memberId)
      .single()
    if (mErr || !member) return NextResponse.json({ ok: false, error: 'Member not found' }, { status: 404 })
    // Members excluded from the latest member import can't place portal orders
    if (member.portal_enabled === false) return NextResponse.json({ ok: false, error: 'Member not found' }, { status: 404 })

    // Delivery branch (pricing & inventory)
    const { data: deliveryBranch, error: bErr } = await supabase
      .from('branches').select('id, code, name')
      .eq('code', deliveryBranchCode)
      .single()
    if (bErr || !deliveryBranch) return NextResponse.json({ ok: false, error: 'Delivery branch not found' }, { status: 400 })

    // Department
    const { data: deptRow, error: dErr } = await supabase
      .from('departments').select('id, name')
      .eq('name', departmentName).single()
    if (dErr || !deptRow) return NextResponse.json({ ok: false, error: 'Department not found' }, { status: 400 })

    const statuses = ['Pending','Posted','Delivered'];
    const sumAmt = (rows) => (rows || []).reduce((s, r) => s + Number(r.total_amount || 0), 0);

    // Cross-module exposure: Food + Exhibition orders in the current year
    const { loanExposure, savingsExposure } = await getCrossModuleExposure(supabase, memberId)

    // Cumulative loan amount in THIS cycle for this member (for cycle cap enforcement).
    let cycleLoanTotal = 0
    if (ordersHasCycle && activeCycle?.id) {
      const { data: cycleLoanRows } = await supabase
        .from('orders')
        .select('total_amount')
        .eq('member_id', memberId)
        .eq('payment_option', 'Loan')
        .eq('cycle_id', activeCycle.id)
        .in('status', statuses)
      cycleLoanTotal = sumAmt(cycleLoanRows)
    }

    const memberSavings = Number(member.savings || 0);
    const globalLimit = Number(member.global_limit || 0);

    // Loan eligibility: compute base from savings, then cap at admin limit.
    // RETIREE RULE: retirees (category R) borrow at most their savings
    // balance — never 5× — mirroring the RAM module and the atomic SQL fn.
    const categoryLower = String(member.category || '').trim().toLowerCase()
    const isRetireeMember = categoryLower === 'r' || categoryLower.includes('retire');
    // min(savings × 5, global limit) FIRST, then what is already borrowed comes
    // off the ceiling — the order the atomic functions use. Capping afterwards
    // let a member with a large existing loan see the whole limit as free room.
    const savingsPower = isRetireeMember ? memberSavings : memberSavings * 5;
    // Savings room (50%, less Savings exposure, none while a loan is out) and
    // the ceiling after what the member already owes — lib/memberLoanEligibility.js.
    const { outstandingLoansTotal, savingsEligible, baseEligible } = memberLoanEligibility({
      savings: memberSavings,
      loans: member.loans,
      loanExposure,
      savingsExposure,
      loanPower: savingsPower,
      globalLimit,
    });
    let loanEligible = baseEligible;  // will be capped by cycle limit below

    // Price lines from DELIVERY branch
    let total = 0
    const pricedLines = []
    for (const l of lines) {
      const sku = l?.sku
      const qty = Number(l?.qty || 0)
      if (!sku || qty <= 0) return NextResponse.json({ ok:false, error:'Invalid line item' }, { status:400 })

      // Retired duplicates (is_active=false) must not satisfy a member's
      // order — the active twin owns the price relationship now.
      const { data: item, error: iErr } = await supabase.from('items').select('item_id, sku').eq('sku', sku).eq('is_active', true).single()
      if (iErr || !item) return NextResponse.json({ ok:false, error:`Item not found: ${sku}` }, { status:400 })

      let priceQuery = supabase
        .from('branch_item_prices')
        .select('id, price')
        .eq('branch_id', deliveryBranch.id)
        .eq('item_id', item.item_id)
      if (pricesHasCycle) priceQuery = priceQuery.eq('cycle_id', activeCycle.id)

      const { data: bip, error: pErr } = await priceQuery.single()
      if (pErr || !bip) return NextResponse.json({ ok:false, error:`No price for ${sku} in this branch` }, { status:400 })

      // Add branch-specific markup if configured
      let markupAmount = 0
      let mkQuery = supabase
        .from('branch_item_markups')
        .select('amount, active')
        .eq('branch_id', deliveryBranch.id)
        .eq('item_id', item.item_id)
      if (markupsHasCycle) mkQuery = mkQuery.eq('cycle_id', activeCycle.id)
      const { data: mk, error: mkErr } = await mkQuery.single()
      if (!mkErr && mk && mk.active) {
        markupAmount = Number(mk.amount || 0)
      }
      const unit_price = Number(bip.price) + markupAmount
      const amount = unit_price * qty
      total += amount

      pricedLines.push({ item_id: item.item_id, branch_item_price_id: bip.id, unit_price, qty, amount })
    }

    let eligibleLoanMaxCap = 0
    let graceLoanMaxCap = 0
    let includeInterestInCap = true
    let loanRatePct = cyclesHasFoodInterestRate ? 0 : 13
    if (cyclesHasFoodPolicy) {
      const { data: policyRow, error: pErr } = await supabase
        .from('cycles')
        .select(
          cyclesHasFoodPolicyV2
            ? `food_loan_eligible_amount_cap,food_loan_grace_amount_cap,food_loan_eligible_amount_cap_pensioner,food_loan_eligible_amount_cap_retiree,food_loan_eligible_amount_cap_active,food_loan_grace_amount_cap_pensioner,food_loan_grace_amount_cap_retiree,food_loan_grace_amount_cap_active,food_loan_cap_include_interest${cyclesHasFoodInterestRate ? ',food_loan_interest_rate_pct' : ''}`
            : `food_loan_eligible_amount_cap,food_loan_grace_amount_cap${cyclesHasFoodInterestRate ? ',food_loan_interest_rate_pct' : ''}`
        )
        .eq('id', activeCycle.id)
        .maybeSingle()
      if (!pErr && policyRow) {
        if (cyclesHasFoodInterestRate) loanRatePct = Math.max(0, Number(policyRow.food_loan_interest_rate_pct || 0))
        const memberCategory = String(member?.category || '').toLowerCase()
        const group =
          memberCategory.includes('pension') ? 'pensioner' : memberCategory.includes('retire') ? 'retiree' : 'active'

        includeInterestInCap = cyclesHasFoodPolicyV2 ? policyRow.food_loan_cap_include_interest !== false : true

        const eligibleFallback = Math.max(0, Math.trunc(Number(policyRow.food_loan_eligible_amount_cap || 0)))
        const graceFallback = Math.max(0, Math.trunc(Number(policyRow.food_loan_grace_amount_cap || 0)))

        if (cyclesHasFoodPolicyV2) {
          const eligibleByGroup = {
            pensioner: Math.max(0, Math.trunc(Number(policyRow.food_loan_eligible_amount_cap_pensioner || 0))),
            retiree: Math.max(0, Math.trunc(Number(policyRow.food_loan_eligible_amount_cap_retiree || 0))),
            active: Math.max(0, Math.trunc(Number(policyRow.food_loan_eligible_amount_cap_active || 0))),
          }
          const graceByGroup = {
            pensioner: Math.max(0, Math.trunc(Number(policyRow.food_loan_grace_amount_cap_pensioner || 0))),
            retiree: Math.max(0, Math.trunc(Number(policyRow.food_loan_grace_amount_cap_retiree || 0))),
            active: Math.max(0, Math.trunc(Number(policyRow.food_loan_grace_amount_cap_active || 0))),
          }
          eligibleLoanMaxCap = (eligibleByGroup[group] || 0) > 0 ? eligibleByGroup[group] : eligibleFallback
          graceLoanMaxCap = (graceByGroup[group] || 0) > 0 ? graceByGroup[group] : graceFallback
        } else {
          eligibleLoanMaxCap = eligibleFallback
          graceLoanMaxCap = graceFallback
        }
      }
    }

    if (cyclesHasFoodInterestRate && !cyclesHasFoodPolicy) {
      const { data: rRow, error: rErr } = await supabase
        .from('cycles')
        .select('food_loan_interest_rate_pct')
        .eq('id', activeCycle.id)
        .maybeSingle()
      if (!rErr && rRow) loanRatePct = Math.max(0, Number(rRow.food_loan_interest_rate_pct || 0))
    }

    const loanRate = Math.max(0, Number(loanRatePct || 0)) / 100
    const loanInterest = paymentOption === 'Loan' ? Math.round(total * loanRate) : 0
    const totalWithInterest = total + loanInterest

    // The amount compared against the cycle's loan cap — the cycle's
    // "include interest in cap" choice decides whether the cap sees the
    // principal or principal + interest. Passed down to the atomic DB
    // function so the locked transaction enforces EXACTLY what the route
    // checked (the stored order total is always the repayable amount).
    const capAmount = paymentOption === 'Loan' ? (includeInterestInCap ? totalWithInterest : total) : total

    // What this order adds to the cycle's loan exposure, compared against
    // facility caps below and in the useGrace computation. Declared here (not
    // inside the Loan block) because useGrace reads it after the limit checks.
    const cumulativeCapAmount = cycleLoanTotal + capAmount

    // Enforce limits
    if (paymentOption === 'Savings') {
      if (outstandingLoansTotal > 0) return NextResponse.json({ ok:false, error:'Savings not allowed while loans outstanding (incl. pending/posted loan apps)' }, { status:400 })
      if (total > savingsEligible)   return NextResponse.json({ ok:false, error:`Total ₦${total.toLocaleString()} exceeds Savings available ₦${savingsEligible.toLocaleString()}` }, { status:400 })
    } else if (paymentOption === 'Loan') {

      // Determine the effective ceiling for this member this cycle:
      //
      // The facility (graceLoanMaxCap) is ADDED to the savings-based eligibility
      // for eligible members — it's a universal pool, not just for non-eligible.
      // The admin-set eligible cap is the absolute ceiling.
      //
      // totalBorrowable = baseEligible + facility (savings-based + grace pool)
      // ceiling          = eligibleCap - cycleLoanUsed (admin cap minus what they've used)
      // loanEligible     = min(totalBorrowable, ceiling)

      if (eligibleLoanMaxCap > 0) {
        // Admin set a ceiling for this category
        const ceiling = Math.max(0, eligibleLoanMaxCap - cycleLoanTotal)
        // Facility pool is flat while base > 0 and decrements from base = 0
        // (amount-based rule — mirrors create_food_order_atomic / foodLoanMath).
        const facilityPool = facilityAvailable({
          baseEligible,
          graceCap: graceLoanMaxCap,
          cycleLoanUsed: cycleLoanTotal,
          savingsPower,
          outstandingLoans: outstandingLoansTotal,
        })
        const totalBorrowable = baseEligible + facilityPool
        loanEligible = Math.min(totalBorrowable, ceiling)

        if (capAmount > loanEligible) {
          return NextResponse.json(
            {
              ok: false,
              error: includeInterestInCap
                ? `Loan limit: ₦${loanEligible.toLocaleString()} remaining this cycle (base ₦${baseEligible.toLocaleString()} + ₦${facilityPool.toLocaleString()} facility, capped at ₦${eligibleLoanMaxCap.toLocaleString()}). Adding ₦${totalWithInterest.toLocaleString()} (incl. ${loanRatePct}% interest) would exceed it.`
                : `Loan limit: ₦${loanEligible.toLocaleString()} remaining this cycle (base ₦${baseEligible.toLocaleString()} + ₦${facilityPool.toLocaleString()} facility, capped at ₦${eligibleLoanMaxCap.toLocaleString()}). Adding ₦${total.toLocaleString()} would exceed it (interest excluded from cap).`,
            },
            { status: 400 }
          )
        }
      } else if (baseEligible > 0) {
        // Member is eligible by savings, but admin hasn't set a cycle cap.
        // Use baseEligible + facility as the limit.
        // Facility pool is flat while base > 0 (matches the SQL function).
        const facilityPool = facilityAvailable({
          baseEligible,
          graceCap: graceLoanMaxCap,
          cycleLoanUsed: cycleLoanTotal,
          savingsPower,
          outstandingLoans: outstandingLoansTotal,
        })
        loanEligible = baseEligible + facilityPool
        if (capAmount > loanEligible) {
          return NextResponse.json(
            {
              ok: false,
              error: includeInterestInCap
                ? `Loan available: ₦${loanEligible.toLocaleString()} (base ₦${baseEligible.toLocaleString()} + ₦${facilityPool.toLocaleString()} facility). Adding ₦${totalWithInterest.toLocaleString()} (incl. ${loanRatePct}% interest) would exceed it.`
                : `Loan available: ₦${loanEligible.toLocaleString()} (base ₦${baseEligible.toLocaleString()} + ₦${facilityPool.toLocaleString()} facility). Adding ₦${total.toLocaleString()} would exceed it (interest excluded from cap).`,
            },
            { status: 400 }
          )
        }
      } else if (graceLoanMaxCap > 0) {
        // Member is not eligible by savings (baseEligible = 0), but admin
        // set a grace/facility cap — allow up to that amount. The pool is
        // their remaining room this cycle: it decrements by the loan orders
        // already taken (amount-based rule — the old once-per-cycle
        // "Facility has already been used" guard is removed; exceeding the
        // pool is caught by the amount check below).
        const graceRemaining = facilityAvailable({
          baseEligible,
          graceCap: graceLoanMaxCap,
          cycleLoanUsed: cycleLoanTotal,
          savingsPower,
          outstandingLoans: outstandingLoansTotal,
        })
        loanEligible = graceRemaining
        if (capAmount > graceRemaining) {
          return NextResponse.json(
            {
              ok: false,
              error: includeInterestInCap
                ? `You are not eligible for Loan (savings insufficient). Facility limit is ₦${graceLoanMaxCap.toLocaleString()} per cycle (₦${graceRemaining.toLocaleString()} remaining). Adding ₦${totalWithInterest.toLocaleString()} (incl. ${loanRatePct}% interest) would exceed it.`
                : `You are not eligible for Loan (savings insufficient). Facility limit is ₦${graceLoanMaxCap.toLocaleString()} per cycle (₦${graceRemaining.toLocaleString()} remaining). Adding ₦${total.toLocaleString()} would exceed it (interest excluded from cap).`,
            },
            { status: 400 }
          )
        }

      } else {
        // No loan caps configured for this cycle — Loan not available
        return NextResponse.json(
          {
            ok: false,
            error: 'Loan payment is not available for this cycle. No loan limits have been configured by the admin.',
          },
          { status: 400 }
        )
      }
    } else if (paymentOption !== 'Cash') {
      return NextResponse.json({ ok:false, error:'Invalid payment option' }, { status:400 })
    }

    // Duplicate guard — same member, payment, and total within 30 seconds
    const createdSince = new Date(Date.now() - 30_000).toISOString()
    let dupeQ = supabase
      .from('orders')
      .select('order_id')
      .eq('member_id', memberId)
      .eq('payment_option', paymentOption)
      .eq('status', 'Pending')
      .eq('total_amount', paymentOption === 'Loan' ? totalWithInterest : total)
      .gte('created_at', createdSince)
      .order('created_at', { ascending: false })
      .limit(1)
    if (ordersHasCycle && activeCycle?.id) dupeQ = dupeQ.eq('cycle_id', activeCycle.id)
    const { data: dupeRows } = await dupeQ
    if ((dupeRows || []).length > 0) {
      return NextResponse.json({ ok: true, order_id: dupeRows[0].order_id, duplicate: true })
    }

    // Atomic order creation: locks the member row, re-checks exposure,
    // and inserts the order + lines in a single transaction to prevent
    // race conditions where concurrent requests both pass the exposure check.
    const finalTotal = paymentOption === 'Loan' ? totalWithInterest : total
    // Mark as grace when member is not eligible by savings (baseEligible = 0)
    // but is using the facility (graceLoanMaxCap > 0).
    const useGrace = ordersHasFoodGraceFlag && paymentOption === 'Loan' && baseEligible <= 0 && graceLoanMaxCap > 0 && cumulativeCapAmount <= graceLoanMaxCap

    const { data: rpcResult, error: rpcErr } = await supabase.rpc('create_food_order_atomic', {
      p_member_id: member.member_id,
      p_member_name: member.full_name,
      p_member_category: member.category || '',
      // orders.branch_id is NOT NULL. It carries the member's home branch,
      // which is only ever written by the Shop page's branch selector — most
      // members have never set it (NULL), and a NULL here makes the atomic
      // insert fail with a raw constraint violation the member can't act on.
      // The delivery branch is what every recent order already carries in both
      // columns, so fall back to it rather than rejecting a valid order.
      p_branch_id: member.branch_id || deliveryBranch.id,
      p_delivery_branch_id: deliveryBranch.id,
      p_department_id: deptRow.id,
      p_payment_option: paymentOption,
      p_total_amount: finalTotal,
      p_cycle_id: ordersHasCycle ? activeCycle.id : null,
      // supabase-js serializes arrays/object trees into jsonb for us; wrapping
      // in JSON.stringify would deliver a jsonb STRING scalar and the function's
      // jsonb_array_elements would fail ("cannot extract elements from a scalar").
      p_lines: pricedLines.map(pl => ({
        item_id: pl.item_id,
        branch_item_price_id: pl.branch_item_price_id,
        unit_price: pl.unit_price,
        qty: pl.qty,
        amount: pl.amount,
      })),
      p_grace_used: useGrace,
      p_cap_amount: capAmount,
    })
    if (rpcErr) return NextResponse.json({ ok:false, error: rpcErr.message }, { status:500 })
    if (!rpcResult?.ok) return NextResponse.json({ ok:false, error: rpcResult?.error || 'Order creation failed' }, { status:400 })

    return NextResponse.json({ ok:true, order_id: rpcResult.order_id, total: finalTotal, paymentOption, eligibility: rpcResult.eligibility, interest: loanInterest, cycle_id: activeCycle.id, cycle_name: activeCycle.name || '' })
  } catch (e) {
    return NextResponse.json({ ok:false, error:e.message || 'Unknown error' }, { status:500 })
  }
}
