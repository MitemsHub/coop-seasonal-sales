// app/api/vendor/exhibition/attendance/route.js
// The stand's attendance sheet: how the exhibition felt, and the raffle item
// being submitted (with its photo). A vendor can correct its own entry while
// the admin has not confirmed it yet.
//
//   GET  /api/vendor/exhibition/attendance        → my entries this season
//   POST /api/vendor/exhibition/attendance        → submit a new entry
//   PATCH /api/vendor/exhibition/attendance       → edit a pending entry
import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabaseServer'
import { getVendorContext } from '../../_session'
import { notify } from '@/lib/notify'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const clean = (v, max) => String(v ?? '').trim().slice(0, max)

export async function GET(req) {
  try {
    const ctx = await getVendorContext(req)
    if (!ctx) return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 })
    const supabase = createClient()
    let query = supabase
      .from('exhibition_attendance')
      .select('id, cycle_id, experience, raffle_item, photo_url, status, confirmed_at, created_at')
      .eq('vendor_id', ctx.vendor_id)
      .order('created_at', { ascending: false })
      .limit(20)
    if (ctx.cycle_id) query = query.eq('cycle_id', ctx.cycle_id)
    const { data, error } = await query
    if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 })
    return NextResponse.json({ ok: true, entries: data || [], cycle_id: ctx.cycle_id })
  } catch (e) {
    return NextResponse.json({ ok: false, error: e.message || 'Failed to load attendance' }, { status: 500 })
  }
}

export async function POST(req) {
  try {
    const ctx = await getVendorContext(req)
    if (!ctx) return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 })

    const body = await req.json().catch(() => ({}))
    const experience = clean(body?.experience, 2000)
    const raffleItem = clean(body?.raffle_item, 200)
    const photoUrl = clean(body?.photo_url, 600)

    if (experience.length < 5) {
      return NextResponse.json({ ok: false, error: 'Tell us a little about your experience (a few words).' }, { status: 400 })
    }
    if (!raffleItem) {
      return NextResponse.json({ ok: false, error: 'Enter the name of the raffle item you are submitting.' }, { status: 400 })
    }
    if (!photoUrl) {
      return NextResponse.json({ ok: false, error: 'Add a photo of the raffle item.' }, { status: 400 })
    }

    const supabase = createClient()

    // One open entry per stand per season: a second submission would look like
    // two raffle tickets from one stand.
    if (ctx.cycle_id) {
      const { data: open } = await supabase
        .from('exhibition_attendance')
        .select('id, status')
        .eq('vendor_id', ctx.vendor_id)
        .eq('cycle_id', ctx.cycle_id)
        .in('status', ['Pending', 'Confirmed'])
        .maybeSingle()
      if (open) {
        return NextResponse.json(
          { ok: false, error: 'You already have an attendance entry for this season.', id: open.id },
          { status: 409 }
        )
      }
    }

    const { data: row, error } = await supabase
      .from('exhibition_attendance')
      .insert({
        vendor_id: ctx.vendor_id,
        cycle_id: ctx.cycle_id,
        experience,
        raffle_item: raffleItem,
        photo_url: photoUrl,
        status: 'Pending',
      })
      .select('id')
      .single()
    if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 })

    const { data: vendor } = await supabase
      .from('exhibition_vendors')
      .select('name')
      .eq('id', ctx.vendor_id)
      .maybeSingle()

    await notify(supabase, {
      audience: 'admin',
      kind: 'attendance-submitted',
      title: 'Attendance entry to confirm',
      body: `${vendor?.name || 'A vendor'} submitted “${raffleItem}” for the raffle.`,
      href: '/admin/exhibition/attendance',
      dedupeKey: `attendance:${row.id}:submitted:admin`,
    })

    return NextResponse.json({ ok: true, id: row.id })
  } catch (e) {
    return NextResponse.json({ ok: false, error: e.message || 'Failed to submit attendance' }, { status: 500 })
  }
}

export async function PATCH(req) {
  try {
    const ctx = await getVendorContext(req)
    if (!ctx) return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 })
    const body = await req.json().catch(() => ({}))
    const id = Math.trunc(Number(body?.id))
    if (!Number.isFinite(id) || id <= 0) {
      return NextResponse.json({ ok: false, error: 'Missing entry id' }, { status: 400 })
    }
    const experience = clean(body?.experience, 2000)
    const raffleItem = clean(body?.raffle_item, 200)
    const photoUrl = clean(body?.photo_url, 600)
    if (experience.length < 5 || !raffleItem || !photoUrl) {
      return NextResponse.json({ ok: false, error: 'Experience, raffle item and photo are all needed.' }, { status: 400 })
    }

    const supabase = createClient()
    const patch = { experience, raffle_item: raffleItem, photo_url: photoUrl }
    const { data, error } = await supabase
      .from('exhibition_attendance')
      .update(patch)
      .eq('id', id)
      .eq('vendor_id', ctx.vendor_id)
      .eq('status', 'Pending')
      .select('id')
    if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 })
    if (!data?.length) {
      return NextResponse.json(
        { ok: false, error: 'This entry has already been confirmed, so it can no longer be edited.' },
        { status: 409 }
      )
    }
    return NextResponse.json({ ok: true })
  } catch (e) {
    return NextResponse.json({ ok: false, error: e.message || 'Failed to save attendance' }, { status: 500 })
  }
}
