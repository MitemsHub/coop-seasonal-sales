// app/api/members/eligibility/route.js
import { NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { getCrossModuleExposure } from '@/lib/crossModuleExposure'
import { facilityAvailable } from '@/lib/foodLoanMath'
import { resolveMemberScope, normalizeMemberId } from '@/lib/memberScope'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY
const supabase = createClient(supabaseUrl, serviceKey)

async function hasColumn(table, column) {
  const { error } = await supabase.from(table).select(column).limit(1)
  return !error
}

export async function GET(req) {
  try {
    const { searchParams } = new URL(req.url)
    // Whose eligibility may this call read? Ownership comes from the signed
    // session: a member is pinned to their own id, admins may name a member
    // for the assisted cart/shop, and anyone else is refused.
    const requested = searchParams.get('member_id') || searchParams.get('id') || ''
    const scope = await resolveMemberScope(req, requested, {
      allow: ['member', 'admin'],
      signedOutError: 'Please sign in to view member eligibility.',
    })
    if (!scope.ok) return scope.response

    const memberId = normalizeMemberId(scope.memberId)
    if (!memberId) {
      return NextResponse.json({ ok: false, error: 'member_id or id required' }, { status: 400 })
    }

    let interestRatePct = 13
    let includeInterestInCap = true
    let activeCycleId = null
    try {
      const cyclesHasInclude = await hasColumn('cycles', 'food_loan_cap_include_interest').catch(() => false)
      const select = cyclesHasInclude ? 'id,food_loan_interest_rate_pct,food_loan_cap_include_interest' : 'id,food_loan_interest_rate_pct'
      const { data: cRow, error: cErr } = await supabase.from('cycles').select(select).eq('is_active', true).maybeSingle()
      if (!cErr && cRow) {
        activeCycleId = cRow.id
        if (cRow.food_loan_interest_rate_pct != null) {
          interestRatePct = Math.max(0, Number(cRow.food_loan_interest_rate_pct || 0))
        }
        if (cyclesHasInclude) {
          includeInterestInCap = cRow.food_loan_cap_include_interest !== false
        }
      }
    } catch {}
    const interestRate = Math.max(0, Number(interestRatePct || 0)) / 100

    // 1) Member snapshot (core balances + category for cycle cap lookup)
    const { data: m, error: mErr } = await supabase
      .from('members')
      .select('member_id,savings,loans,global_limit,category,portal_enabled')
      .eq('member_id', memberId)
      .single()
    if (mErr || !m || m.portal_enabled === false) {
      return NextResponse.json({ ok: false, error: 'Member not found' }, { status: 404 })
    }

    // ── Which session owns the portal's Available credit? ──────────────
    // Food first. Once no food cycle is active, an open exhibition season
    // takes over the same figure, so the dashboard never advertises credit
    // left over from a closed distribution.
    if (!activeCycleId) {
      try {
        const now = Date.now()
        const { data: xRows } = await supabase
          .from('exhibition_cycles')
          .select('id,code,name,starts_at,ends_at')
          .eq('status', 'active')
          .order('created_at', { ascending: false })
          .limit(3)
        const live = (xRows || []).find((c) => {
          if (c.starts_at && new Date(c.starts_at).getTime() > now) return false
          if (c.ends_at && new Date(c.ends_at).getTime() <= now) return false
          return true
        })
        if (live) {
          const { data: xExp, error: xErr } = await supabase.rpc('check_exhibition_exposure_atomic', {
            p_member_id: memberId,
            p_payment_option: 'Loan',
            p_total_amount: 0,
            p_cycle_id: Number(live.id),
          })
          if (!xErr && xExp && xExp.ok !== false) {
            return NextResponse.json({
              ok: true,
              session: 'exhibition',
              eligibility: {
                savingsEligible: Number(xExp.savingsEligible || 0),
                loanEligible: Number(xExp.loanEligible || 0),
                outstandingLoansTotal: Number(xExp.outstandingLoansTotal || 0),
                savingsExposure: Number(xExp.savingsExposure || 0),
                loanExposure: Number(xExp.loanExposure || 0),
                session: 'exhibition',
                sessionLabel: live.name || live.code || `Exhibition ${live.id}`,
                cycleId: live.id,
                cycleCode: live.code || null,
              },
              memberSnapshot: {
                savings: Number(m.savings || 0),
                loans: Number(m.loans || 0),
                globalLimit: Number(m.global_limit || 0),
              },
            })
          }
        }
      } catch {
        // Fall through to the food calculation, which reports zero when closed.
      }
    }

    // 2) Cross-module exposure: Food + Exhibition + RAM orders in the current year
    const { loanExposure, savingsExposure } = await getCrossModuleExposure(supabase, memberId)

    // 3) Compute limits (exposure-aware)
    const savings = Number(m.savings || 0)
    const loans = Number(m.loans || 0)
    const globalLimit = Number(m.global_limit || 0)

    // A residue under one naira is interest rounding, not a loan: it reads ₦0
    // and must not zero the savings allowance. Matches the sub-₦1 clamp in
    // migrations/zzz-loan-residue-tolerance.sql.
    const rawOutstanding = loans + loanExposure
    const outstandingLoansTotal = rawOutstanding < 1 ? 0 : rawOutstanding
    
    // Savings follows original rule (50% of savings) and does NOT include facility
    const savingsBase = 0.5 * savings
    const savingsEligible = outstandingLoansTotal > 0 ? 0 : Math.max(0, savingsBase - savingsExposure)

    // ── Member group from the category code ───────────────────────────
    // Categories are the single-letter codes: A = Active, P = Pensioner,
    // R = Retiree (E = Exhibition?).  Keep includes() fallbacks so any
    // legacy full-word category ("Pensioner", "Retirey") still resolves.
    const memberCategory = String(m?.category || '').toLowerCase()
    const group = memberCategory === 'p' || memberCategory.includes('pension')
      ? 'pensioner' : memberCategory === 'r' || memberCategory.includes('retire')
        ? 'retiree' : 'active'

    // Loan eligibility: compute base from savings, then cap at admin limit.
    // baseEligible = how much the member CAN borrow based on their savings.
    // The admin-configured cycle cap is the CEILING — the member cannot
    // exceed it, but can borrow less if their savings don't support more.
    // RETIREE RULE: retirees (category R) may borrow at most their savings
    // balance — never 5× — mirroring the RAM module and the atomic SQL fn.
    const rawLoanLimit = group === 'retiree' ? savings : savings * 5
    const effectiveLimit = globalLimit > 0 ? Math.min(rawLoanLimit, globalLimit) : rawLoanLimit
    const baseEligible = Math.max(0, effectiveLimit - outstandingLoansTotal)
    let loanEligible = 0  // will be set after cycle cap is read

    // ── Cycle-level food loan cap enforcement ──────────────────────────
    // The admin-configured per-category cycle cap is the hard ceiling for
    // how much a member can borrow via Loan in a single cycle.  When the
    // cap is set, loanEligible is further reduced to never exceed the
    // remaining cycle capacity (cap minus what the member already has in
    // Pending/Posted/Delivered loan orders this cycle).
    let cycleLoanCap = null       // the admin-set per-category cap (null = no cap set)
    let cycleLoanUsed = 0         // cumulative loan total this cycle
    let graceLoanCap = 0          // grace (non-eligible) cycle cap
    try {
      const cyclesHasPolicy = await hasColumn('cycles', 'food_loan_eligible_amount_cap').catch(() => false)
      if (cyclesHasPolicy && activeCycleId) {
        const cyclesHasPolicyV2 = await hasColumn('cycles', 'food_loan_eligible_amount_cap_pensioner').catch(() => false)
        const hasCycleIdCol = await hasColumn('orders', 'cycle_id').catch(() => false)

        const selectCols = cyclesHasPolicyV2
          ? 'id,food_loan_eligible_amount_cap,food_loan_grace_amount_cap,food_loan_eligible_amount_cap_pensioner,food_loan_eligible_amount_cap_retiree,food_loan_eligible_amount_cap_active,food_loan_grace_amount_cap_pensioner,food_loan_grace_amount_cap_retiree,food_loan_grace_amount_cap_active'
          : 'id,food_loan_eligible_amount_cap,food_loan_grace_amount_cap'
        const { data: policyRow } = await supabase
          .from('cycles')
          .select(selectCols)
          .eq('id', activeCycleId)
          .maybeSingle()

        if (policyRow) {
          // `group` was resolved from the category code above.
          const eligibleFallback = Math.max(0, Math.trunc(Number(policyRow.food_loan_eligible_amount_cap || 0)))
          const graceFallback = Math.max(0, Math.trunc(Number(policyRow.food_loan_grace_amount_cap || 0)))

          if (cyclesHasPolicyV2) {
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
            cycleLoanCap = (eligibleByGroup[group] || 0) > 0 ? eligibleByGroup[group] : eligibleFallback
            graceLoanCap = (graceByGroup[group] || 0) > 0 ? graceByGroup[group] : graceFallback
          } else {
            cycleLoanCap = eligibleFallback
            graceLoanCap = graceFallback
          }

          // Cumulative loan amount already in this cycle (Pending/Posted/Delivered).
          // Also fetched when only a facility cap is configured: the facility
          // pool decrements with this cycle's loan orders for base = 0 members.
          if (hasCycleIdCol && (cycleLoanCap > 0 || graceLoanCap > 0)) {
            const statuses = ['Pending', 'Posted', 'Delivered']
            const { data: cycleRows } = await supabase
              .from('orders')
              .select('total_amount')
              .eq('member_id', memberId)
              .eq('payment_option', 'Loan')
              .eq('cycle_id', activeCycleId)
              .in('status', statuses)
            cycleLoanUsed = (cycleRows || []).reduce((s, r) => s + Number(r.total_amount || 0), 0)
          }
        }
      }
    } catch {}

    // Apply cycle cap as ceiling.
    // The facility (graceLoanCap) is ADDED to the savings-based eligibility
    // for eligible members — it's a universal pool, not just for non-eligible.
    // The admin-set eligible cap is the absolute ceiling.
    //
    // totalBorrowable = baseEligible + facility (savings-based + grace pool)
    // ceiling          = eligibleCap - cycleLoanUsed (admin cap minus what they've used)
    // loanEligible     = min(totalBorrowable, ceiling)
    let cycleLoanRemaining = null
    // Facility pool: flat while base > 0 (base already nets out cycle usage
    // through exposure), decrements from base = 0 — the amount-based rule
    // that replaced the once-per-cycle "Facility has already been used"
    // guard. Mirrors create_food_order_atomic and lib/foodLoanMath.js.
    const facility = facilityAvailable({
      baseEligible,
      graceCap: graceLoanCap,
      cycleLoanUsed,
      savingsPower: rawLoanLimit,
      outstandingLoans: outstandingLoansTotal,
    })
    if (cycleLoanCap != null && cycleLoanCap > 0) {
      cycleLoanRemaining = Math.max(0, cycleLoanCap - cycleLoanUsed)
      const totalBorrowable = baseEligible + facility
      loanEligible = Math.min(totalBorrowable, cycleLoanRemaining)
    } else {
      // No cycle cap configured — member gets their full base + facility
      loanEligible = baseEligible + facility
    }

    // A credit facility only exists while a cycle is open. With no active food
    // cycle (and no live exhibition season, which returns earlier) there is
    // nothing to spend this cycle, so report zero instead of the savings-based
    // numbers that used to linger after a module closed.
    const hasLiveCycle = !!activeCycleId

    return NextResponse.json({
      ok: true,
      session: hasLiveCycle ? 'food' : 'none',
      eligibility: {
        session: hasLiveCycle ? 'food' : 'none',
        savingsEligible: hasLiveCycle ? savingsEligible : 0,
        loanEligible: hasLiveCycle ? loanEligible : 0,
        baseEligible,  // savings×5 - outstanding (before cycle cap)
        outstandingLoansTotal,
        savingsExposure,
        loanExposure,
        include_interest_in_cap: includeInterestInCap,
        interest_rate: interestRate,
        interest_rate_pct: interestRatePct,
        // Cycle-level food loan cap info (for UI display)
        cycleLoanCap,
        cycleLoanUsed,
        cycleLoanRemaining,
        graceLoanCap,
        group,
        retireeRule: group === 'retiree',
      },
      memberSnapshot: {
        savings,
        loans,
        globalLimit,
      },
    })
  } catch (e) {
    return NextResponse.json({ ok: false, error: e.message || 'Unknown error' }, { status: 500 })
  }
}
