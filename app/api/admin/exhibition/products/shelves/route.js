// app/api/admin/exhibition/products/shelves/route.js
//   POST /api/admin/exhibition/products/shelves   { cycle_id? }
// Recomputes and stores the shelf every product belongs on (the shop's own
// logic, run once) so the catalogue can filter and page by shelf in SQL.
//
// Run it after a bulk import, or for a season whose products predate the
// shelf_key column. Product create/edit refreshes its own stand, so this is a
// repair pass rather than something to run constantly.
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
