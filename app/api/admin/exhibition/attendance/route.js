// app/api/admin/exhibition/attendance/route.js
// The admin side of the attendance sheet: what the stands submitted, and the
// confirmation that thanks them.
//
//   GET   ?status=Pending|Confirmed   → every entry, newest first
//   PATCH { ids: [...], action: 'confirm' }
import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabaseServer'
import { validateSession } from '@/lib/validation'
import { notify } from '@/lib/notify'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET(req) {
  try {
    const session = await validateSession(req, 'admin')
    if (!session.valid) return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 })

    const url = new URL(req.url)
    const status = url.searchParams.get('status') || ''
    const supabase = createClient()

    let query = supabase
      .from('exhibition_attendance')
      .select('id, vendor_id, cycle_id, experience, raffle_item, photo_url, status, confirmed_at, confirmed_by, created_at')
      .order('created_at', { ascending: false })
      .limit(200)
    if (['Pending', 'Confirmed'].includes(status)) query = query.eq('status', status)

    const { data, error } = await query
    if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 })

    const vendorIds = [...new Set((data || []).map((r) => Number(r.vendor_id)).filter(Boolean))]
    const vendorById = new Map()
    if (vendorIds.length) {
      // A stand's branch is an id on the row and a name in branches — reading a
      // `branch` column here silently returned nothing and labelled every entry
      // "Vendor #id".
      const { data: vendors } = await supabase
        .from('exhibition_vendors')
        .select('id, name, branch_id')
        .in('id', vendorIds)
      const branchIds = [...new Set((vendors || []).map((v) => Number(v.branch_id)).filter(Boolean))]
      const branchNameById = new Map()
      if (branchIds.length) {
        const { data: branches } = await supabase.from('branches').select('id, name').in('id', branchIds)
        for (const b of branches || []) branchNameById.set(Number(b.id), b.name)
      }
      for (const v of vendors || []) {
        vendorById.set(Number(v.id), { ...v, branch: branchNameById.get(Number(v.branch_id)) || '' })
      }
    }

    const entries = (data || []).map((r) => ({
      ...r,
      vendor_name: vendorById.get(Number(r.vendor_id))?.name || `Vendor #${r.vendor_id}`,
      vendor_branch: vendorById.get(Number(r.vendor_id))?.branch || '',
    }))

    return NextResponse.json({
      ok: true,
      entries,
      counts: {
        pending: entries.filter((e) => e.status === 'Pending').length,
        confirmed: entries.filter((e) => e.status === 'Confirmed').length,
      },
    })
  } catch (e) {
    return NextResponse.json({ ok: false, error: e.message || 'Failed to load attendance' }, { status: 500 })
  }
}

export async function PATCH(req) {
  try {
    const session = await validateSession(req, 'admin')
    if (!session.valid) return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 })

    const body = await req.json().catch(() => ({}))
    if (String(body?.action || '') !== 'confirm') {
      return NextResponse.json({ ok: false, error: 'Unknown action' }, { status: 400 })
    }
    const ids = (Array.isArray(body?.ids) ? body.ids : [body?.ids])
      .map((n) => Math.trunc(Number(n)))
      .filter((n) => Number.isFinite(n) && n > 0)
    if (!ids.length) return NextResponse.json({ ok: false, error: 'No entries selected' }, { status: 400 })

    const supabase = createClient()
    const now = new Date().toISOString()
    const actor = String(session.claims?.name || session.claims?.sub || 'admin').slice(0, 80)

    const { data: rows, error } = await supabase
      .from('exhibition_attendance')
      .update({ status: 'Confirmed', confirmed_at: now, confirmed_by: actor })
      .in('id', ids)
      .eq('status', 'Pending')
      .select('id, vendor_id, raffle_item')
    if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 })

    // The thank-you is the point of the confirmation, so it is written for each
    // stand — and only once per entry, so re-confirming says nothing new.
    for (const row of rows || []) {
      await notify(supabase, {
        audience: 'vendor',
        audienceId: String(row.vendor_id),
        kind: 'attendance-confirmed',
        title: 'Thank you from the Coop',
        body: `Your attendance and “${row.raffle_item}” were received and confirmed. Thank you for joining the exhibition.`,
        href: '/vendor/attendance',
        dedupeKey: `attendance:${row.id}:confirmed:vendor:${row.vendor_id}`,
      })
    }

    return NextResponse.json({ ok: true, confirmed: (rows || []).length })
  } catch (e) {
    return NextResponse.json({ ok: false, error: e.message || 'Failed to confirm attendance' }, { status: 500 })
  }
}
