// app/api/vendor/exhibition/messages/route.js
// The stand's side of the member chat: one thread per member, and the messages
// inside it. A stand only ever sees its own threads — the vendor_id comes from
// the signed cookie, never from the request.
//
//   GET   ?member_id=A25862   → that thread (and marks it read)
//   GET                       → my threads, newest first
//   POST  { member_id, body } → reply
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
    const url = new URL(req.url)
    const memberId = clean(url.searchParams.get('member_id'), 40).toUpperCase()
    const supabase = createClient()

    if (memberId) {
      const { data, error } = await supabase
        .from('exhibition_messages')
        .select('id, member_id, sender_role, body, created_at')
        .eq('vendor_id', ctx.vendor_id)
        .eq('member_id', memberId)
        .order('id', { ascending: true })
        .limit(300)
      if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 })
      return NextResponse.json({ ok: true, member_id: memberId, messages: data || [] })
    }

    const { data, error } = await supabase
      .from('exhibition_messages')
      .select('id, member_id, sender_role, body, vendor_read_at, created_at')
      .eq('vendor_id', ctx.vendor_id)
      .order('id', { ascending: false })
      .limit(400)
    if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 })

    const threads = new Map()
    for (const m of data || []) {
      if (!threads.has(m.member_id)) {
        threads.set(m.member_id, {
          member_id: m.member_id,
          last_body: m.body,
          last_at: m.created_at,
          last_sender: m.sender_role,
          unread: 0,
        })
      }
      const t = threads.get(m.member_id)
      if (m.sender_role === 'member' && !m.vendor_read_at) t.unread += 1
    }

    const ids = [...threads.keys()]
    if (ids.length) {
      const { data: members } = await supabase
        .from('members')
        .select('member_id, full_name, phone')
        .in('member_id', ids)
      for (const m of members || []) {
        const t = threads.get(m.member_id)
        if (t) {
          t.member_name = m.full_name || m.member_id
          t.member_phone = m.phone || ''
        }
      }
    }

    return NextResponse.json({ ok: true, threads: [...threads.values()] })
  } catch (e) {
    return NextResponse.json({ ok: false, error: e.message || 'Failed to load messages' }, { status: 500 })
  }
}

export async function POST(req) {
  try {
    const ctx = await getVendorContext(req)
    if (!ctx) return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 })
    const body = await req.json().catch(() => ({}))
    const memberId = clean(body?.member_id, 40).toUpperCase()
    const text = clean(body?.body, 2000)
    if (!memberId || !text) {
      return NextResponse.json({ ok: false, error: 'A member and a message are required.' }, { status: 400 })
    }

    const supabase = createClient()
    // Only a member this stand has actually sold to can be messaged, so a
    // mistyped id cannot open a thread with a stranger.
    const { data: line } = await supabase
      .from('exhibition_order_lines')
      .select('id, order_id')
      .eq('vendor_id', ctx.vendor_id)
      .limit(500)
    const orderIds = [...new Set((line || []).map((l) => Number(l.order_id)).filter(Boolean))]
    let known = false
    if (orderIds.length) {
      const { data: order } = await supabase
        .from('exhibition_orders')
        .select('id')
        .in('id', orderIds)
        .eq('member_id', memberId)
        .limit(1)
      known = Boolean(order?.length)
    }
    const { data: existing } = await supabase
      .from('exhibition_messages')
      .select('id')
      .eq('vendor_id', ctx.vendor_id)
      .eq('member_id', memberId)
      .limit(1)

    if (!known && !existing?.length) {
      return NextResponse.json({ ok: false, error: 'That member has no thread with your stand yet.' }, { status: 403 })
    }

    const { data: row, error } = await supabase
      .from('exhibition_messages')
      .insert({ vendor_id: ctx.vendor_id, member_id: memberId, sender_role: 'vendor', body: text })
      .select('id, created_at')
      .single()
    if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 })

    await notify(supabase, {
      audience: 'member',
      audienceId: memberId,
      kind: 'message',
      title: 'New message from your vendor',
      body: text.slice(0, 120),
      href: '/exhibition/messages',
      dedupeKey: `message:${row.id}:member:${memberId}`,
    })

    return NextResponse.json({ ok: true, id: row.id, created_at: row.created_at })
  } catch (e) {
    return NextResponse.json({ ok: false, error: e.message || 'Failed to send' }, { status: 500 })
  }
}

export async function PATCH(req) {
  try {
    const ctx = await getVendorContext(req)
    if (!ctx) return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 })
    const body = await req.json().catch(() => ({}))
    const memberId = clean(body?.member_id, 40).toUpperCase()
    if (!memberId) return NextResponse.json({ ok: false, error: 'Missing member' }, { status: 400 })
    const supabase = createClient()
    const { error } = await supabase
      .from('exhibition_messages')
      .update({ vendor_read_at: new Date().toISOString() })
      .eq('vendor_id', ctx.vendor_id)
      .eq('member_id', memberId)
      .eq('sender_role', 'member')
      .is('vendor_read_at', null)
    if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 })
    return NextResponse.json({ ok: true })
  } catch (e) {
    return NextResponse.json({ ok: false, error: e.message || 'Failed to mark read' }, { status: 500 })
  }
}
