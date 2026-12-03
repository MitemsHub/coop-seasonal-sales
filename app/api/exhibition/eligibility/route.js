// app/api/exhibition/eligibility/route.js
// Read-only exhibition eligibility for the storefront: the same numbers
// checkout enforces (annual limit minus loans taken, with the category /
// pensioner / retiree rules). The RPC is called with a zero amount, so it
// locks the member row, returns the figures and spends nothing.
//   GET /api/exhibition/eligibility — the signed-in member's figures (an admin
//   may pass ?member_id= to inspect another member).
import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabaseServer'
import { resolveMemberScope } from '@/lib/memberScope'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url)
    const scope = await resolveMemberScope(request, searchParams.get('member_id'), { allow: ['member', 'admin'] })
    if (!scope.ok) return scope.response
    const memberId = scope.memberId
    if (!memberId) return NextResponse.json({ ok: false, error: 'member_id is required' }, { status: 400 })

    const supabase = createClient()
    const { data: member } = await supabase
      .from('members')
      .select('member_id, portal_enabled')
      .eq('member_id', memberId)
      .maybeSingle()
    if (!member || member.portal_enabled === false) {
      return NextResponse.json({ ok: false, error: 'Member not found' }, { status: 404 })
    }

    // The season is org-wide; take the live one (status active + open window).
    const { data: cycles, error: cErr } = await supabase
      .from('exhibition_cycles')
      // The cap basis travels with the figures: the storefront used to assume
      // interest always counted, so carts that fit the season's own rule were
      // blocked at checkout (A25785: ₦278,500 of goods inside ₦285,650 of room,
      // refused for ₦52,915 of interest the season excludes).
      .select('id, starts_at, ends_at, loan_interest_rate_pct, exh_loan_cap_include_interest')
      .eq('status', 'active')
      .order('created_at', { ascending: false })
      .limit(2)
    if (cErr) return NextResponse.json({ ok: false, error: cErr.message }, { status: 500 })

    const now = Date.now()
    const cycle = (cycles || []).find((c) => {
      if (c.starts_at && new Date(c.starts_at).getTime() > now) return false
      if (c.ends_at && new Date(c.ends_at).getTime() <= now) return false
      return true
    })
    if (!cycle) {
      return NextResponse.json({
        ok: true,
        open: false,
        cycle: null,
        eligibility: { savingsEligible: 0, loanEligible: 0 },
      })
    }

    const { data, error } = await supabase.rpc('check_exhibition_exposure_atomic', {
      p_member_id: memberId,
      p_payment_option: 'Loan',
      p_total_amount: 0,
      p_cycle_id: Number(cycle.id),
    })
    if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 })
    if (!data?.ok) {
      return NextResponse.json({ ok: false, error: data?.error || 'Could not check eligibility' }, { status: 400 })
    }

    const includeInterestInCap = cycle.exh_loan_cap_include_interest !== false

    return NextResponse.json({
      ok: true,
      open: true,
      cycle: {
        id: cycle.id,
        loan_interest_rate_pct: Number(cycle.loan_interest_rate_pct ?? 13),
        include_interest_in_cap: includeInterestInCap,
      },
      eligibility: {
        savingsEligible: Number(data.savingsEligible || 0),
        loanEligible: Number(data.loanEligible || 0),
      },
    })
  } catch (e) {
    return NextResponse.json({ ok: false, error: e.message || 'Failed to check eligibility' }, { status: 500 })
  }
}
