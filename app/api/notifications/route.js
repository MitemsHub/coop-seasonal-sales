// app/api/notifications/route.js
// The inbox behind the toast: every desk reads its own notifications here.
//
//   GET  ?audience=admin|vendor|member&after=<id>&limit=20
//   PATCH { audience, ids?: [..], all?: true }   → mark read
//
// Who you are is decided by the session cookie for that audience, never by the
// query string: a vendor cannot read the admin desk's inbox by asking for it.
import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabaseServer'
import { validateSession } from '@/lib/validation'
import { getVendorContext } from '../vendor/_session'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

function memberIdOf(claims) {
  const raw = claims?.member_id || claims?.staff_id || claims?.sub || ''
  return String(raw).trim().toUpperCase()
}

async function resolveAudience(req, requested) {
  if (requested === 'admin') {
    const session = await validateSession(req, 'admin')
    if (!session.valid) return null
    return { audience: 'admin', audienceId: '' }
  }
  if (requested === 'vendor') {
    const ctx = await getVendorContext(req)
    if (!ctx) return null
    return { audience: 'vendor', audienceId: String(ctx.vendor_id) }
  }
  if (requested === 'member') {
    const session = await validateSession(req, 'member')
    if (!session.valid) return null
    const id = memberIdOf(session.claims)
    if (!id) return null
    return { audience: 'member', audienceId: id }
  }
  return null
}

export async function GET(req) {
  try {
    const url = new URL(req.url)
    const who = await resolveAudience(req, url.searchParams.get('audience') || '')
    if (!who) return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 })

    const limit = Math.min(50, Math.max(1, Math.trunc(Number(url.searchParams.get('limit') || 20))))
    const supabase = createClient()

    const { data, error } = await supabase
      .from('notifications')
      .select('id, kind, title, body, href, read_at, created_at')
      .eq('audience', who.audience)
      .eq('audience_id', who.audienceId)
      .order('id', { ascending: false })
      .limit(limit)
    if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 })

    const { count, error: countErr } = await supabase
      .from('notifications')
      .select('id', { count: 'exact', head: true })
      .eq('audience', who.audience)
      .eq('audience_id', who.audienceId)
      .is('read_at', null)
    if (countErr) console.error('notifications unread count:', countErr.message)

    return NextResponse.json({ ok: true, notifications: data || [], unread: count || 0 })
  } catch (e) {
    return NextResponse.json({ ok: false, error: e.message || 'Failed to load notifications' }, { status: 500 })
  }
}

export async function PATCH(req) {
  try {
    const body = await req.json().catch(() => ({}))
    const who = await resolveAudience(req, String(body?.audience || ''))
    if (!who) return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 })

    const supabase = createClient()
    let query = supabase
      .from('notifications')
      .update({ read_at: new Date().toISOString() })
      .eq('audience', who.audience)
      .eq('audience_id', who.audienceId)
      .is('read_at', null)

    if (!body?.all) {
      const ids = (Array.isArray(body?.ids) ? body.ids : [body?.ids])
        .map((n) => Math.trunc(Number(n)))
        .filter((n) => Number.isFinite(n) && n > 0)
      if (!ids.length) return NextResponse.json({ ok: false, error: 'No notification ids' }, { status: 400 })
      query = query.in('id', ids)
    }

    const { error } = await query
    if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 })
    return NextResponse.json({ ok: true })
  } catch (e) {
    return NextResponse.json({ ok: false, error: e.message || 'Failed to update notifications' }, { status: 500 })
  }
}
