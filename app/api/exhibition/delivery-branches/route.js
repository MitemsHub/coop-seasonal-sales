// app/api/exhibition/delivery-branches/route.js
// Member-facing list of delivery branches taking part in the OPEN season.
// The exhibition season is org-wide (one cycle for every branch, like Food and
// RAM), so this list comes from the branches that actually have products in the
// live cycle — not from one cycle row per branch.
//   GET /api/exhibition/delivery-branches
// Returns [{ code, name }].
//
// It used to read every active product row in the season (9,148 of them) just
// to collect the distinct branch ids, and the cart awaits this before it can
// paint. The catalogue's shared shell already answers the same question —
// branches that sell this season and hold a sellable product, with each
// branch's participation row — so this route reads that cached document
// instead and applies the same open/closed rule the shop does.
import { NextResponse } from 'next/server'
import { getShopShell } from '@/lib/exhibitionShopCache'
import { describeBranchParticipation } from '@/lib/exhibitionBranchAccess'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

function isMissingTable(error, table) {
  const code = String(error?.code || '')
  if (code === '42P01') return true
  const msg = `${error?.message || ''} ${error?.details || ''}`.toLowerCase()
  return msg.includes(String(table || '').toLowerCase()) && (msg.includes('does not exist') || msg.includes('could not find the table'))
}

export async function GET() {
  try {
    const shell = await getShopShell()
    if (!shell.ok) {
      if (isMissingTable(shell.error, 'exhibition')) {
        // Module not set up yet — treat as no open delivery locations.
        return NextResponse.json({ ok: true, branches: [] })
      }
      return NextResponse.json({ ok: false, error: shell.error?.message || 'Failed to load delivery branches' }, { status: 500 })
    }

    const cycle = shell.shell?.cycle || null
    if (!cycle) return NextResponse.json({ ok: true, branches: [] })

    const seasonWindow = { opens_at: cycle.starts_at, closes_at: cycle.ends_at }
    const branches = (shell.shell?.branches || [])
      .filter((b) => describeBranchParticipation(b.participation || null, Date.now(), seasonWindow).openForOrders)
      .map((b) => ({ code: b.code, name: b.name || b.code }))
      .sort((a, b) => String(a.name).localeCompare(String(b.name)))

    return NextResponse.json({ ok: true, branches })
  } catch (e) {
    return NextResponse.json({ ok: false, error: e.message || 'Failed to load delivery branches' }, { status: 500 })
  }
}
