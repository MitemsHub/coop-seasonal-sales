// app/api/admin/exhibition/summary/route.js
// Dashboard summary for the Coop Exhibition module.
//   GET /api/admin/exhibition/summary
import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabaseServer'
import { validateSession } from '@/lib/validation'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

function isMissingTable(error, table) {
  const code = String(error?.code || '')
  if (code === '42P01') return true
  const msg = `${error?.message || ''} ${error?.details || ''}`.toLowerCase()
  return msg.includes(String(table || '').toLowerCase()) && (msg.includes('does not exist') || msg.includes('could not find the table'))
}

// PostgREST (Supabase) caps a single response at 1000 rows. Every table read
// below is paged: an unpaged read silently dropped everything past the 1000th
// order line, which is why vendors whose sales fell past that point were
// missing or understated in "By Vendor" even though they had confirmed orders.
const PAGE = 1000

async function selectAll(build) {
  const rows = []
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await build().range(from, from + PAGE - 1)
    if (error) return { data: rows, error }
    const chunk = data || []
    rows.push(...chunk)
    if (chunk.length < PAGE) return { data: rows, error: null }
  }
}

// Member categories are single-letter codes in the roster: A = Active,
// R = Retiree, P = Pensioner, E = Coop Staff (the same labels the counter
// invoice uses). Anything else — a blank or a stray letter — falls into
// "Other" so the table stays one row per member type.
const MEMBER_CATEGORY_LABELS = { A: 'Active', R: 'Retiree', P: 'Pensioner', E: 'Coop Staff' }
const MEMBER_CATEGORY_ORDER = ['Active', 'Pensioner', 'Retiree', 'Coop Staff', 'Other']

function memberCategoryLabel(raw) {
  return MEMBER_CATEGORY_LABELS[String(raw || '').trim().charAt(0).toUpperCase()] || 'Other'
}

export async function GET(request) {
  const session = await validateSession(request, 'admin')
  if (!session.valid) return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 })

  try {
    const supabase = createClient()

    const [cyclesRes, vendorsRes, ordersRes, payRes] = await Promise.all([
      supabase
        .from('exhibition_cycles')
        .select('id, name, code, status, vendor_deduction_rate_pct, loan_interest_rate_pct, created_at, starts_at, ends_at, branch_id'),
      // branch_id and cycle_id are here for the dashboard's location filter:
      // a season now trades in several branches, and the desk needs to look at
      // one of them without the other locations' stands and orders mixed in.
      supabase.from('exhibition_vendors').select('id, name, cycle_id, branch_id, branches:branch_id(name, code)'),
      selectAll(() =>
        supabase
          .from('exhibition_orders')
          .select('id, order_id, status, total_amount, member_id, member_name_snapshot, payment_option, created_at, cycle_id, branch_id')
      ),
      selectAll(() =>
        supabase.from('exhibition_vendor_payment_status').select('id, vendor_id, paid, amount')
      ),
    ])

    if (cyclesRes.error && isMissingTable(cyclesRes.error, 'exhibition')) {
      return NextResponse.json({ ok: false, error: 'Coop Exhibition is not set up yet. Run migrations/add-coop-exhibition-module.sql in Supabase.' }, { status: 500 })
    }
    const cycles = cyclesRes.error ? [] : cyclesRes.data || []
    const vendors = vendorsRes.error ? [] : vendorsRes.data || []
    const orders = ordersRes.error ? [] : ordersRes.data || []
    const payments = payRes.error ? [] : payRes.data || []

    // Support optional cycle_id param — when provided, scope to that cycle
    // instead of all active cycles. This lets the admin dashboard show
    // historical data for any past cycle.
    const { searchParams } = new URL(request.url)
    const requestedCycleId = searchParams.get('cycle_id')
      ? Number(searchParams.get('cycle_id'))
      : null
    // Optional location scope. Unset means every branch of the season, which is
    // what the dashboard showed before branches were a choice.
    const requestedBranchId = Number(searchParams.get('branch_id') || 0) || null

    const activeCycles = cycles.filter((c) => c.status === 'active')
    // The most recently created active season — drives the "closes on"
    // timeline shown next to the dashboard's Exhibition switcher pill.
    const activeCycle = [...activeCycles].sort(
      (a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0)
    )[0] || null

    // If a specific cycle was requested, scope to it; otherwise use all active cycles
    const targetCycleIds = requestedCycleId
      ? new Set([requestedCycleId])
      : new Set(activeCycles.map((c) => Number(c.id)))
    const cycleOrders = orders.filter((o) => targetCycleIds.has(Number(o.cycle_id)))
    const activeOrders = requestedBranchId
      ? cycleOrders.filter((o) => Number(o.branch_id) === requestedBranchId)
      : cycleOrders
    // Stands in scope. Without a location this is every stand in the module,
    // the figure the card has always reported.
    const scopedVendors = requestedBranchId
      ? vendors.filter((v) => Number(v.branch_id) === requestedBranchId)
      : vendors
    // Every location that has a stand this season, so narrowing to one branch
    // never empties the picker with no way back. Read from the season's stands
    // rather than the filtered rows above, for the same reason.
    const locationMap = new Map()
    for (const v of vendors) {
      if (requestedCycleId && Number(v.cycle_id) !== requestedCycleId) continue
      const id = Number(v.branch_id)
      if (!id || locationMap.has(id)) continue
      locationMap.set(id, { id, name: v.branches?.name || `Branch ${id}`, code: v.branches?.code || '' })
    }
    const locations = [...locationMap.values()].sort((a, b) => String(a.name).localeCompare(String(b.name)))
    // Everything money-shaped in this report (totals, payment split, status
    // table, vendor ranking) leaves cancelled orders out; the order COUNTS the
    // dashboard cards show must use the same set, or the dashboard's "Orders"
    // read one higher than the report's By Status for no reason the desk can
    // see. Cancelled stays visible in byStatus and in all_orders.
    const notCancelled = activeOrders.filter((o) => o.status !== 'Cancelled')

    // Order figures report the ACTIVE period (the current season across the
    // live branches), mirroring the rep-side active-cycle scoping. The
    // per-cycle comparison below keeps the historical view for payouts.
    // Per-cycle loan interest rate (for computing principal vs interest split)
    const cycleRateMap = new Map(cycles.map((c) => [Number(c.id), Math.max(0, Number(c.loan_interest_rate_pct ?? 13)) / 100]))
    const activeCycleRate = activeCycle ? (cycleRateMap.get(Number(activeCycle.id)) || 0.13) : 0.13

    // The exhibition pipeline has exactly four states now. There is no
    // separate Delivered bucket to fold in.
    const byStatus = { Pending: 0, Approved: 0, Confirmed: 0, Cancelled: 0 }
    // Cash is not an exhibition payment method (stands are paid directly), so
    // there is no cash bucket to report: only Loan and Savings reach the books.
    const byPayment = { Loan: { orders: 0, amount: 0 }, Savings: { orders: 0, amount: 0 } }
    const byLocation = new Map()
    let amount = 0
    let loanPrincipal = 0
    let loanInterest = 0
    let savingsAmount = 0
    for (const o of activeOrders) {
      if (byStatus[o.status] !== undefined) byStatus[o.status]++
    }
    for (const o of notCancelled) {
      const total = Number(o.total_amount || 0)
      amount += total
      const payKey = String(o.payment_option || '')
      if (byPayment[payKey]) { byPayment[payKey].orders++; byPayment[payKey].amount += total }
      // Loan principal/interest split (computed from cycle rate)
      if (payKey === 'Loan') {
        const rate = cycleRateMap.get(Number(o.cycle_id)) || activeCycleRate
        const denom = 1 + rate
        const principal = denom > 0 ? Math.round(total / denom) : total
        const interest = total - principal
        loanPrincipal += principal
        loanInterest += interest
      } else if (payKey === 'Savings') {
        savingsAmount += total
      }
    }
    const amounts = { total: amount, loans: loanPrincipal + loanInterest, savings: savingsAmount }

    // ── Vendor ranking from a paged read of the order lines ───────────
    // (By Category is a member-category table, built from the orders below.)
    let vendorsByValue = []
    if (targetCycleIds.size) {
      const linesRes = await selectAll(() =>
        supabase
          .from('exhibition_order_lines')
          .select('order_id, vendor_id, amount, orders:order_id(cycle_id, status, branch_id)')
          .in('orders.cycle_id', Array.from(targetCycleIds))
          .neq('orders.status', 'Cancelled')
      )
      if (linesRes.error) {
        console.warn('[exhibition-summary] order lines read failed:', linesRes.error.message)
      }
      const vendorRows = vendorsRes?.data || []
      const vendorName = new Map(vendorRows.map((v) => [Number(v.id), v.name || '']))
      const acc = new Map()
      for (const l of linesRes.data || []) {
        const cid = Number(l.orders?.cycle_id)
        if (!targetCycleIds.has(cid)) continue
        // A vendor's line counts only for the location in scope; the stand may
        // trade in several seasons and the desk asked about this one branch.
        if (requestedBranchId && Number(l.orders?.branch_id) !== requestedBranchId) continue
        const vid = Number(l.vendor_id)
        acc.set(vid, (acc.get(vid) || 0) + Number(l.amount || 0))
      }
      vendorsByValue = Array.from(acc.entries())
        .map(([vendor_id, value]) => ({ vendor_id, vendor_name: vendorName.get(vendor_id) || 'Vendor', value }))
        .sort((a, b) => b.value - a.value)
    }

    // ── By Category: the co-op's member types ─────────────────────────
    // Active / Pensioner / Retiree / Coop Staff, from each order's member
    // record. Amounts are order totals (loan interest included), the same
    // basis as By Payment and By Delivery Location, so the rows add up to the
    // report's Total Amount. Vendor trade labels are free text and produced
    // dozens of near-duplicate rows, so they are not used here.
    const byCategory = new Map()
    const categoryByMember = new Map()
    const memberIds = [
      ...new Set(
        notCancelled
          .map((o) => String(o.member_id || '').trim().toUpperCase())
          .filter(Boolean)
      ),
    ]
    for (let i = 0; i < memberIds.length; i += 100) {
      const chunk = memberIds.slice(i, i + 100)
      const { data, error } = await supabase
        .from('members')
        .select('member_id, category')
        .in('member_id', chunk)
      if (error) {
        console.warn('[exhibition-summary] member category read failed:', error.message)
        continue
      }
      for (const m of data || []) {
        categoryByMember.set(String(m.member_id || '').trim().toUpperCase(), memberCategoryLabel(m.category))
      }
    }
    for (const o of notCancelled) {
      const key = String(o.member_id || '').trim().toUpperCase()
      const label = categoryByMember.get(key) || 'Other'
      const agg = byCategory.get(label) || { key: label, orders: 0, amount: 0 }
      agg.orders += 1
      agg.amount += Number(o.total_amount || 0)
      byCategory.set(label, agg)
    }
    const byCategoryArr = [...byCategory.values()].sort(
      (a, b) => MEMBER_CATEGORY_ORDER.indexOf(a.key) - MEMBER_CATEGORY_ORDER.indexOf(b.key)
    )

    // ── Per-cycle payout figures for the dashboard chart ──────────────
    // Gross = non-cancelled line totals, deduction at the cycle's vendor
    // rate, net = what vendors are owed. Paid is vendor-aware: a vendor
    // counts as paid only when ALL of their payment rows for the cycle are
    // paid (the same rule the payouts page uses), so a partially-paid
    // multi-order vendor never leaks a partial amount into the totals.
    const recentCycles = [...cycles]
      .sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0))
      .slice(0, 10)
    const recentCycleIds = recentCycles.map((c) => Number(c.id))
    const deductionRate = new Map(
      recentCycles.map((c) => [Number(c.id), Math.max(0, Number(c.vendor_deduction_rate_pct ?? 0)) / 100])
    )
    const payAcc = new Map(recentCycleIds.map((id) => [id, { gross: 0, paid: 0 }]))
    if (recentCycleIds.length) {
      const [linesRes, payAllRes] = await Promise.all([
        selectAll(() =>
          supabase
            .from('exhibition_order_lines')
            .select('vendor_id, order_id, amount, orders:order_id(cycle_id, status)')
            .in('orders.cycle_id', recentCycleIds)
            .neq('orders.status', 'Cancelled')
        ),
        selectAll(() =>
          supabase
            .from('exhibition_vendor_payment_status')
            .select('cycle_id, vendor_id, amount, paid')
            .in('cycle_id', recentCycleIds)
        ),
      ])
      // Gross per (cycle, vendor) and paid-state per (cycle, vendor).
      const grossByVendor = new Map()
      if (!linesRes.error) {
        for (const l of linesRes.data || []) {
          const cid = Number(l.orders?.cycle_id)
          const cur = payAcc.get(cid)
          if (cur) cur.gross += Number(l.amount || 0)
          const key = `${cid}|${Number(l.vendor_id)}`
          grossByVendor.set(key, (grossByVendor.get(key) || 0) + Number(l.amount || 0))
        }
      }
      const paidStateByVendor = new Map()
      if (!payAllRes.error) {
        for (const p of payAllRes.data || []) {
          const key = `${Number(p.cycle_id)}|${Number(p.vendor_id)}`
          const cur = paidStateByVendor.get(key) || { allPaid: true, count: 0 }
          cur.count += 1
          if (!p.paid) cur.allPaid = false
          paidStateByVendor.set(key, cur)
        }
      }
      for (const cid of recentCycleIds) {
        const rate = deductionRate.get(cid) || 0
        let paid = 0
        for (const [key, info] of paidStateByVendor) {
          if (!info.allPaid || info.count === 0 || !key.startsWith(`${cid}|`)) continue
          const vid = key.slice(String(cid).length + 1)
          const gross = grossByVendor.get(`${cid}|${vid}`) || 0
          paid += Math.max(0, Math.round(gross * (1 - rate)))
        }
        payAcc.set(cid, { gross: payAcc.get(cid)?.gross || 0, paid })
      }
    }
    const cycle_payouts = recentCycles.map((c) => {
      const acc = payAcc.get(Number(c.id)) || { gross: 0, paid: 0 }
      const rate = deductionRate.get(Number(c.id)) || 0
      const gross = Math.round(acc.gross)
      const deduction = Math.round(gross * rate)
      const net = Math.max(0, gross - deduction)
      const paid = Math.min(net, Math.round(acc.paid))
      return {
        cycle_id: c.id,
        name: c.name || '',
        code: c.code || '',
        status: c.status || '',
        gross,
        deduction,
        net,
        paid,
        balance: Math.max(0, net - paid),
      }
    })

    // By delivery branch (from orders)
    const branchNameMap = new Map()
    if (targetCycleIds.size) {
      let branchQuery = supabase
        .from('exhibition_orders')
        .select('branch_id, total_amount, status, branches:branch_id(name)')
        .in('cycle_id', Array.from(targetCycleIds))
        .neq('status', 'Cancelled')
      if (requestedBranchId) branchQuery = branchQuery.eq('branch_id', requestedBranchId)
      const { data: branchOrders } = await selectAll(() => branchQuery)
      for (const o of branchOrders || []) {
        const bId = Number(o.branch_id)
        if (!branchNameMap.has(bId)) branchNameMap.set(bId, o.branches?.name || `Branch ${bId}`)
        const bName = branchNameMap.get(bId)
        if (!byLocation.has(bName)) byLocation.set(bName, { key: bName, orders: 0, amount: 0 })
        const agg = byLocation.get(bName)
        agg.orders += 1
        agg.amount += Number(o.total_amount || 0)
      }
    }
    const byLocationArr = Array.from(byLocation.values()).sort((a, b) => b.amount - a.amount)

    return NextResponse.json({
      ok: true,
      summary: {
        cycles: cycles.length,
        active_cycles: activeCycles.length,
        active_cycle: activeCycle
          ? {
              id: Number(activeCycle.id),
              name: activeCycle.name || '',
              code: activeCycle.code || '',
              starts_at: activeCycle.starts_at || null,
              ends_at: activeCycle.ends_at || null,
              loan_interest_rate_pct: activeCycle.loan_interest_rate_pct ?? 13,
            }
          : null,
        // Locations in scope: the stands' branches plus where orders delivered,
        // so a new location with a stand but no orders yet still reads as one.
        branches: new Set([
          ...activeOrders.map((o) => Number(o.branch_id)),
          ...scopedVendors.map((v) => Number(v.branch_id)),
        ].filter(Boolean)).size,
        vendors: scopedVendors.length,
        // Locations the picker beside the cycle selector offers.
        locations,
        branch_id: requestedBranchId,
        orders: notCancelled.length,
        all_orders: activeOrders.length,
        byStatus,
        byPayment: Object.entries(byPayment).filter(([, v]) => v.orders > 0).map(([key, v]) => ({ key, ...v })),
        byCategory: byCategoryArr,
        byLocation: byLocationArr,
        amount,
        loanPrincipal,
        loanInterest,
        loanTotal: loanPrincipal + loanInterest,
        amounts,
        vendors_by_value: vendorsByValue,
        active_orders: notCancelled.length,
        active_amount: notCancelled.reduce((s, o) => s + Number(o.total_amount || 0), 0),
        // Vendor-aware: only vendors whose payment rows are ALL paid count,
        // so a partially-paid multi-order vendor is excluded entirely. The
        // figure is the sum of those vendors' paid row amounts (checkout-time
        // gross snapshots); the authoritative net paid per season lives in
        // cycle_payouts, which applies the deduction rate.
        paid_to_vendors: (() => {
          const state = new Map()
          for (const p of payments) {
            const vid = Number(p.vendor_id)
            const cur = state.get(vid) || { allPaid: true, count: 0 }
            cur.count += 1
            if (!p.paid) cur.allPaid = false
            state.set(vid, cur)
          }
          const fullyPaid = new Set([...state].filter(([, s]) => s.allPaid && s.count > 0).map(([vid]) => vid))
          return payments.filter((p) => fullyPaid.has(Number(p.vendor_id))).reduce((s, p) => s + Number(p.amount || 0), 0)
        })(),
        cycle_payouts,
        recent_orders: [...activeOrders]
          .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
          .slice(0, 8)
          .map((o) => ({ id: o.id, status: o.status, total_amount: o.total_amount, member_name_snapshot: o.member_name_snapshot || '', member_id: o.member_id, order_id: o.order_id, payment_option: o.payment_option, created_at: o.created_at })),
      },
    })
  } catch (e) {
    return NextResponse.json({ ok: false, error: e.message || 'Failed to load summary' }, { status: 500 })
  }
}
