// app/api/admin/exhibition/cycle-branches/route.js
// Per-branch participation inside an exhibition season.
//   GET    ?cycle_id=              — every branch + its state, window and counts
//   POST   { cycle_id, branch_id }  — add or update a branch (upsert)
//   DELETE ?cycle_id=&branch_id=    — remove the row (back to legacy behaviour)
//
// Keyed by (cycle_id, branch_id) rather than row id, so one upsert serves both
// "add a branch" and "change its state": the panel never has to hold an id.
import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabaseServer'
import { validateSession, sanitizeString } from '@/lib/validation'
import { BRANCH_PARTICIPATION_STATUSES, describeBranchParticipation } from '@/lib/exhibitionBranchAccess'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const CYCLE_FIELDS = 'id, name, code, status, starts_at, ends_at'
const PARTICIPATION_FIELDS = 'id, cycle_id, branch_id, status, opens_at, closes_at, note'

// PostgREST stops at its max-rows setting (1,000 on this project), so an
// unpaged read made every branch report exactly "1000 products / 1000 orders"
// however much trade the season really held. Count in the database instead:
// `count: 'exact', head: true` counts the whole filtered set and returns no
// rows, so it is exact at any size — and one small request per figure beats
// paging 9,000 products onto the screen.
async function countBranch(supabase, cycleId, branchId) {
  const base = (table) =>
    supabase
      .from(table)
      .select('id', { count: 'exact', head: true })
      .eq('cycle_id', cycleId)
      .eq('branch_id', branchId)
  const [vendors, products, orders, openOrders] = await Promise.all([
    base('exhibition_vendors'),
    base('exhibition_products').eq('status', 'active'),
    base('exhibition_orders'),
    base('exhibition_orders').in('status', ['Pending', 'Approved']),
  ])
  const error = vendors.error || products.error || orders.error || openOrders.error
  if (error) return { error }
  return {
    vendors: vendors.count ?? 0,
    products: products.count ?? 0,
    orders: orders.count ?? 0,
    open_orders: openOrders.count ?? 0,
  }
}

function isMissingTable(error) {
  const code = String(error?.code || '')
  return code === '42P01' || code === 'PGRST205'
}

function toIsoOrNull(value) {
  if (value === undefined) return undefined
  if (value === null || value === '') return null
  const t = new Date(value)
  return Number.isFinite(t.getTime()) ? t.toISOString() : null
}

async function loadCycle(supabase, rawId) {
  const id = Math.trunc(Number(rawId || 0))
  const { data } = id > 0
    ? await supabase.from('exhibition_cycles').select(CYCLE_FIELDS).eq('id', id).maybeSingle()
    : await supabase.from('exhibition_cycles').select(CYCLE_FIELDS).eq('status', 'active').maybeSingle()
  return data || null
}

export async function GET(request) {
  const session = await validateSession(request, 'admin')
  if (!session.valid) return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 })

  try {
    const { searchParams } = new URL(request.url)
    const supabase = createClient()
    const cycle = await loadCycle(supabase, searchParams.get('cycle_id'))
    if (!cycle) return NextResponse.json({ ok: true, cycle: null, branches: [], participation_ready: true })
    const cycleId = Number(cycle.id)

    const [branchesRes, participantsRes] = await Promise.all([
      supabase.from('branches').select('id, code, name').order('name'),
      supabase.from('exhibition_cycle_branches').select(PARTICIPATION_FIELDS).eq('cycle_id', cycleId),
    ])
    if (branchesRes.error) return NextResponse.json({ ok: false, error: branchesRes.error.message }, { status: 500 })

    // A deploy ahead of the SQL must not break the panel: report "not ready"
    // and fall back to the legacy (implicit) state per branch.
    const pErr = participantsRes.error
    if (pErr && !isMissingTable(pErr)) return NextResponse.json({ ok: false, error: pErr.message }, { status: 500 })
    const participationReady = !pErr
    const byBranch = new Map((participantsRes.data || []).map((r) => [Number(r.branch_id), r]))

    // Count only the branches this panel shows. Without the participation
    // table there is no list to scope to, so the figures stay unknown ('—')
    // beside the setup banner instead of becoming a made-up zero.
    const countedIds = [...byBranch.keys()]
    const counted = await Promise.all(countedIds.map((id) => countBranch(supabase, cycleId, id)))
    const countError = counted.find((c) => c.error)?.error
    if (countError) {
      // A failed count is not a count of zero: say so rather than showing a
      // number the desk would plan around.
      return NextResponse.json(
        { ok: false, error: `Could not count this season's trade: ${countError.message}` },
        { status: 500 }
      )
    }
    const counts = new Map(countedIds.map((id, i) => [id, counted[i]]))
    const seasonWindow = { opens_at: cycle.starts_at, closes_at: cycle.ends_at }
    const now = Date.now()

    const rows = (branchesRes.data || []).map((b) => {
      const id = Number(b.id)
      const stored = byBranch.get(id) || null
      const access = describeBranchParticipation(stored, now, seasonWindow)
      return {
        branch_id: id,
        code: b.code || '',
        name: b.name || b.code || '',
        in_season: Boolean(stored) || !participationReady,
        status: stored?.status || 'live',
        opens_at: stored?.opens_at || null,
        closes_at: stored?.closes_at || null,
        note: stored?.note || '',
        effective_status: access.effectiveStatus,
        open_for_orders: access.openForOrders,
        reason: access.reason,
        vendors: counts.get(id)?.vendors ?? null,
        products: counts.get(id)?.products ?? null,
        orders: counts.get(id)?.orders ?? null,
        open_orders: counts.get(id)?.open_orders ?? null,
      }
    })

    return NextResponse.json({
      ok: true,
      cycle: {
        id: cycleId,
        name: cycle.name || '',
        code: cycle.code || '',
        status: cycle.status || '',
        starts_at: cycle.starts_at || null,
        ends_at: cycle.ends_at || null,
      },
      participation_ready: participationReady,
      branches: rows,
    })
  } catch (e) {
    return NextResponse.json({ ok: false, error: e.message || 'Failed to load branch participation' }, { status: 500 })
  }
}

export async function POST(request) {
  const session = await validateSession(request, 'admin')
  if (!session.valid) return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 })

  try {
    const body = await request.json().catch(() => ({}))
    const cycleId = Math.trunc(Number(body.cycle_id || 0))
    const branchId = Math.trunc(Number(body.branch_id || 0))
    if (!(cycleId > 0)) return NextResponse.json({ ok: false, error: 'Cycle is required' }, { status: 400 })
    if (!(branchId > 0)) return NextResponse.json({ ok: false, error: 'Branch is required' }, { status: 400 })

    const status = body.status ? String(body.status) : ''
    if (status && !BRANCH_PARTICIPATION_STATUSES.includes(status)) {
      return NextResponse.json(
        { ok: false, error: `Status must be one of ${BRANCH_PARTICIPATION_STATUSES.join(', ')}` },
        { status: 400 }
      )
    }

    const supabase = createClient()
    const [cycleRes, branchRes, existingRes] = await Promise.all([
      supabase.from('exhibition_cycles').select('id').eq('id', cycleId).maybeSingle(),
      supabase.from('branches').select('id').eq('id', branchId).maybeSingle(),
      supabase
        .from('exhibition_cycle_branches')
        .select(PARTICIPATION_FIELDS)
        .eq('cycle_id', cycleId)
        .eq('branch_id', branchId)
        .maybeSingle(),
    ])
    if (!cycleRes.data) return NextResponse.json({ ok: false, error: 'Cycle not found' }, { status: 404 })
    if (!branchRes.data) return NextResponse.json({ ok: false, error: 'Branch not found' }, { status: 404 })
    if (existingRes.error) {
      if (isMissingTable(existingRes.error)) {
        return NextResponse.json(
          {
            ok: false,
            error: 'Branch participation is not set up yet. Run migrations/add-exhibition-cycle-branches.sql in Supabase.',
          },
          { status: 500 }
        )
      }
      return NextResponse.json({ ok: false, error: existingRes.error.message }, { status: 500 })
    }
    const existing = existingRes.data

    // Dates: an explicit null clears, undefined keeps what is stored.
    const opensAt = body.opens_at === undefined ? existing?.opens_at ?? null : toIsoOrNull(body.opens_at)
    const closesAt = body.closes_at === undefined ? existing?.closes_at ?? null : toIsoOrNull(body.closes_at)
    if (opensAt && closesAt && new Date(closesAt).getTime() <= new Date(opensAt).getTime()) {
      return NextResponse.json({ ok: false, error: 'The closing date must be after the opening date' }, { status: 400 })
    }

    const row = {
      cycle_id: cycleId,
      branch_id: branchId,
      status: status || existing?.status || 'planned',
      opens_at: opensAt,
      closes_at: closesAt,
      note:
        body.note === undefined
          ? existing?.note || ''
          : sanitizeString(String(body.note || ''), { maxLength: 500, encodeHtml: false }),
    }

    const { data, error } = await supabase
      .from('exhibition_cycle_branches')
      .upsert(row, { onConflict: 'cycle_id,branch_id' })
      .select(PARTICIPATION_FIELDS)
      .single()
    if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 })

    return NextResponse.json({ ok: true, participation: data })
  } catch (e) {
    return NextResponse.json({ ok: false, error: e.message || 'Failed to save branch participation' }, { status: 500 })
  }
}

export async function DELETE(request) {
  const session = await validateSession(request, 'admin')
  if (!session.valid) return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 })

  try {
    const { searchParams } = new URL(request.url)
    const cycleId = Math.trunc(Number(searchParams.get('cycle_id') || 0))
    const branchId = Math.trunc(Number(searchParams.get('branch_id') || 0))
    if (!(cycleId > 0) || !(branchId > 0)) {
      return NextResponse.json({ ok: false, error: 'cycle_id and branch_id are required' }, { status: 400 })
    }

    const supabase = createClient()

    // Never drop a branch that holds live trade: removing the row would make
    // the branch permanently participating again (legacy fallback).
    const [{ count: openOrders }, { count: products }] = await Promise.all([
      supabase
        .from('exhibition_orders')
        .select('id', { count: 'exact', head: true })
        .eq('cycle_id', cycleId)
        .eq('branch_id', branchId)
        .in('status', ['Pending', 'Approved']),
      supabase
        .from('exhibition_products')
        .select('id', { count: 'exact', head: true })
        .eq('cycle_id', cycleId)
        .eq('branch_id', branchId)
        .eq('status', 'active'),
    ])
    if ((openOrders || 0) > 0 || (products || 0) > 0) {
      return NextResponse.json(
        {
          ok: false,
          error: `This branch still has ${openOrders || 0} open order(s) and ${products || 0} active product(s). Close it instead of removing it.`,
        },
        { status: 400 }
      )
    }

    const { error } = await supabase
      .from('exhibition_cycle_branches')
      .delete()
      .eq('cycle_id', cycleId)
      .eq('branch_id', branchId)
    if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 })
    return NextResponse.json({ ok: true })
  } catch (e) {
    return NextResponse.json({ ok: false, error: e.message || 'Failed to remove branch' }, { status: 500 })
  }
}
