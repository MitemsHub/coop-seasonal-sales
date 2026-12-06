// app/api/admin/exhibition/raffle/route.js
// Raffle desk: which members bought enough this season to earn a ticket.
//   GET /api/admin/exhibition/raffle?cycle_id=...&min_amount=1000000
//
// A ticket is issued on confirmation: qualifying spend is the sum of the
// member's CONFIRMED exhibition orders in the season. A pending or merely
// approved order is not a completed purchase yet, and a cancelled one never
// was, so neither buys a ticket. Each qualifying member holds one ticket; the
// page draws the winner, this route only decides who is in the hat.
//
// Qualifying spend is the VALUE OF THE GOODS, from the order lines. A loan
// order's total carries interest on top of the goods (at this season's rate),
// so measuring a ticket on total_amount let a loan member clear the threshold
// on a smaller basket than a savings member buying the same things. Lines are
// the goods value for both payment options.
import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabaseServer'
import { validateSession } from '@/lib/validation'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const PAGE = 1000
const ORDER_ID_CHUNK = 100
const DEFAULT_MIN = 1000000

export async function GET(request) {
  const session = await validateSession(request, 'admin')
  if (!session.valid) return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 })

  try {
    const { searchParams } = new URL(request.url)
    const cycleId = Math.trunc(Number(searchParams.get('cycle_id') || 0))
    // An absent min_amount must mean the default, not zero: Number(null) is 0,
    // which put every member with any confirmed order on the wheel.
    const minParam = (searchParams.get('min_amount') || '').trim()
    const rawMin = minParam ? Number(minParam) : NaN
    const minAmount = Number.isFinite(rawMin) && rawMin >= 0 ? rawMin : DEFAULT_MIN
    // One desk per location: the entries (and so the wheel) are the orders that
    // were placed at that branch, not every branch's orders in the season.
    const branchId = Math.trunc(Number(searchParams.get('branch_id') || 0))

    const supabase = createClient()

    // ── Seasons (for the picker) ─────────────────────────────────────
    const { data: cycles, error: cycleError } = await supabase
      .from('exhibition_cycles')
      .select('id, name, code, status, starts_at, ends_at')
      .order('created_at', { ascending: false })
    if (cycleError) return NextResponse.json({ ok: false, error: cycleError.message }, { status: 500 })

    const list = cycles || []
    const cycle =
      list.find((c) => Number(c.id) === cycleId) ||
      list.find((c) => c.status === 'active') ||
      list[0] ||
      null

    if (!cycle) {
      return NextResponse.json({
        ok: true,
        cycles: [],
        cycle: null,
        min_amount: minAmount,
        branches: [],
        branch: null,
        entries: [],
        totals: { members: 0, orders: 0, amount: 0 },
      })
    }

    // ── Every confirmed order in the season ──────────────────────────
    const orders = []
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await supabase
        .from('exhibition_orders')
        .select('id, order_id, member_id, member_name_snapshot, total_amount, status, branch_id, created_at')
        .eq('cycle_id', Number(cycle.id))
        .eq('status', 'Confirmed')
        .order('id', { ascending: true })
        .range(from, from + PAGE - 1)
      if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 })
      const chunk = data || []
      orders.push(...chunk)
      if (chunk.length < PAGE) break
    }

    // The branches that took part, for the desk's location picker. Built from
    // every confirmed order (not the filtered set) so narrowing to one branch
    // does not empty the picker and leave no way back.
    const branchIdsInSeason = [...new Set(orders.map((o) => Number(o.branch_id)).filter((n) => Number.isFinite(n) && n > 0))]
    const branchList = []
    if (branchIdsInSeason.length) {
      const { data: branches } = await supabase
        .from('branches')
        .select('id, name, code')
        .in('id', branchIdsInSeason)
        .order('name')
      for (const b of branches || []) branchList.push({ id: Number(b.id), name: b.name || '', code: b.code || '' })
    }
    const scopedOrders = branchId > 0 ? orders.filter((o) => Number(o.branch_id) === branchId) : orders
    const branch = branchId > 0 ? branchList.find((b) => b.id === branchId) || null : null

    // Goods value per order (see the header): order lines are the basket,
    // order total_amount is the basket plus loan interest. Read paged — an
    // unpaged read is silently capped at 1000 rows.
    const goodsByOrder = new Map()
    const orderIds = scopedOrders.map((o) => Number(o.id)).filter((id) => Number.isFinite(id))
    for (let i = 0; i < orderIds.length; i += ORDER_ID_CHUNK) {
      const chunk = orderIds.slice(i, i + ORDER_ID_CHUNK)
      const lines = []
      for (let from = 0; ; from += PAGE) {
        const { data, error } = await supabase
          .from('exhibition_order_lines')
          .select('order_id, amount')
          .in('order_id', chunk)
          .range(from, from + PAGE - 1)
        if (error) {
          console.warn('[raffle] order lines read failed:', error.message)
          break
        }
        const rows = data || []
        lines.push(...rows)
        if (rows.length < PAGE) break
      }
      for (const l of lines) {
        const id = Number(l.order_id)
        goodsByOrder.set(id, (goodsByOrder.get(id) || 0) + Number(l.amount || 0))
      }
    }

    const byMember = new Map()
    for (const o of scopedOrders) {
      const key = String(o.member_id || '').trim().toUpperCase()
      if (!key) continue
      const cur = byMember.get(key) || {
        member_id: key,
        member_name: '',
        orders: 0,
        amount: 0,
        branch_id: null,
        last_order_at: null,
      }
      cur.orders += 1
      if (!cur.branch_id && Number(o.branch_id) > 0) cur.branch_id = Number(o.branch_id)
      cur.amount += goodsByOrder.get(Number(o.id)) ?? Number(o.total_amount || 0)
      if (!cur.member_name && o.member_name_snapshot) cur.member_name = String(o.member_name_snapshot)
      if (o.created_at && (!cur.last_order_at || o.created_at > cur.last_order_at)) cur.last_order_at = o.created_at
      byMember.set(key, cur)
    }

    const qualifying = [...byMember.values()].filter((m) => m.amount >= minAmount)

    // Names and phone numbers for the qualifying members only.
    const detail = new Map()
    const ids = qualifying.map((m) => m.member_id)
    for (let i = 0; i < ids.length; i += 100) {
      const chunk = ids.slice(i, i + 100)
      const { data } = await supabase
        .from('members')
        .select('member_id, full_name, phone, branches:branch_id(name, code)')
        .in('member_id', chunk)
      for (const m of data || []) {
        detail.set(String(m.member_id || '').trim().toUpperCase(), m)
      }
    }

    const entries = qualifying
      .map((m) => {
        const row = detail.get(m.member_id) || {}
        return {
          member_id: m.member_id,
          member_name: row.full_name || m.member_name || '',
          phone: row.phone || '',
          branch_name: row.branches?.name || '',
          branch_code: row.branches?.code || '',
          // The location the qualifying order was placed at, which is what the
          // desk is drawing for when a location is selected.
          order_branch_id: m.branch_id || null,
          orders: m.orders,
          amount: m.amount,
          last_order_at: m.last_order_at,
        }
      })
      .sort((a, b) => b.amount - a.amount)

    return NextResponse.json({
      ok: true,
      cycles: list.map((c) => ({
        id: Number(c.id),
        name: c.name || '',
        code: c.code || '',
        status: c.status || '',
        starts_at: c.starts_at || null,
        ends_at: c.ends_at || null,
      })),
      cycle: {
        id: Number(cycle.id),
        name: cycle.name || '',
        code: cycle.code || '',
        status: cycle.status || '',
        starts_at: cycle.starts_at || null,
        ends_at: cycle.ends_at || null,
      },
      min_amount: minAmount,
      branches: branchList,
      branch,
      entries,
      totals: {
        members: entries.length,
        orders: entries.reduce((sum, e) => sum + e.orders, 0),
        amount: entries.reduce((sum, e) => sum + e.amount, 0),
        shopping_members: byMember.size,
      },
    })
  } catch (e) {
    return NextResponse.json({ ok: false, error: e.message || 'Failed to load raffle entries' }, { status: 500 })
  }
}
