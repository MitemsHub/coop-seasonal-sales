// app/api/exhibition/stands/rail/route.js
// The featured-stands rail, on its own request.
//
//   GET /api/exhibition/stands/rail?branch_code=ABUJA
//
// The rail used to ride on the catalogue response: every page of products also
// carried all 106 stands (~26KB) even though the rail is the same list for the
// whole visit. The catalogue now sends products and facet counts only, and this
// route answers the rail from the shared cache (lib/exhibitionShopCache.js,
// 30 seconds, shared across instances), so the products payload is what the
// grid draws and nothing more.
//
// One stand here is the card shape only — id, name, category, hall, address,
// stand number, banner and a one-line pitch. The full record (about, opening
// hours, phone, pickup instructions) is read by the stand's own page through
// /api/exhibition/stand-detail.
import { NextResponse } from 'next/server'
import { resolveMemberScope } from '@/lib/memberScope'
import { describeBranchParticipation } from '@/lib/exhibitionBranchAccess'
import { getShopShell, getStandsRail } from '@/lib/exhibitionShopCache'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET(req) {
  try {
    const { searchParams } = new URL(req.url)
    const scope = await resolveMemberScope(req, searchParams.get('member_id'), { allow: ['member', 'admin'] })
    if (!scope.ok) return scope.response

    const shellRes = await getShopShell()
    if (!shellRes.ok) {
      return NextResponse.json({ ok: false, error: shellRes.error?.message || 'Failed to load stands' }, { status: 500 })
    }
    const shell = shellRes.shell || {}
    const cycle = shell.cycle || null
    if (!cycle) return NextResponse.json({ ok: true, branch_code: '', branch: '', stands: [], total: 0 })

    // Same open/closed rule as the shop: a location that is not taking orders
    // is not a pickup option, so its rail is not offered either.
    const seasonWindow = { opens_at: cycle.starts_at, closes_at: cycle.ends_at }
    const openBranches = (shell.branches || []).filter(
      (b) => describeBranchParticipation(b.participation || null, Date.now(), seasonWindow).openForOrders
    )
    const requested = String(searchParams.get('branch_code') || '').trim().toUpperCase()
    const branch =
      (requested && openBranches.find((b) => String(b.code || '').toUpperCase() === requested)) ||
      openBranches[0] ||
      null
    if (!branch) return NextResponse.json({ ok: true, branch_code: '', branch: '', stands: [], total: 0 })

    const rail = await getStandsRail(Number(cycle.id), Number(branch.id))
    if (!rail.ok) {
      return NextResponse.json({ ok: false, error: rail.error?.message || 'Failed to load stands' }, { status: 500 })
    }

    return NextResponse.json(
      {
        ok: true,
        branch_code: branch.code || '',
        branch: branch.name || branch.code || '',
        stands: rail.stands,
        total: rail.stands.length,
      },
      { headers: { 'Server-Timing': `stands;desc="${rail.source}"` } }
    )
  } catch (e) {
    return NextResponse.json({ ok: false, error: e.message || 'Failed to load stands' }, { status: 500 })
  }
}
