// app/api/admin/exhibition/products/shelves/route.js
//   POST /api/admin/exhibition/products/shelves   { cycle_id? }
// Recomputes and stores the shelf every product belongs on (the shop's own
// logic, run once) so the catalogue can filter and page by shelf in SQL.
//
// Nothing needs this to keep the shop correct — a product gets its shelf when
// it is created, imported or approved, and the catalogue repairs any row that
// arrives by another route (a direct SQL insert) on its own after a shop
// request. This stays as the one-button sweep for a whole season, for example
// after restoring data by hand or when the shelf rules themselves change.
import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabaseServer'
import { validateSession } from '@/lib/validation'
import { refreshCycleShelfKeys } from '@/lib/exhibitionShelfKeys'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 60

export async function POST(request) {
  const session = await validateSession(request, 'admin')
  if (!session.valid) return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 })

  try {
    const body = await request.json().catch(() => ({}))
    const supabase = createClient()
    const requested = Math.trunc(Number(body.cycle_id || 0))

    const { data: cycle } = requested > 0
      ? await supabase.from('exhibition_cycles').select('id, name, status').eq('id', requested).maybeSingle()
      : await supabase.from('exhibition_cycles').select('id, name, status').eq('status', 'active').maybeSingle()
    if (!cycle) return NextResponse.json({ ok: false, error: 'No season to update' }, { status: 404 })

    const result = await refreshCycleShelfKeys(supabase, Number(cycle.id))
    return NextResponse.json({ ok: true, cycle, ...result })
  } catch (e) {
    return NextResponse.json({ ok: false, error: e.message || 'Failed to update shelves' }, { status: 500 })
  }
}

export async function GET() {
  return NextResponse.json({ ok: false, error: 'Method not allowed' }, { status: 405 })
}
