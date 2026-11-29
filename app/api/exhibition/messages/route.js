// app/api/exhibition/messages/route.js
// The member's side of the shop chat: the stands they have bought from, and
// the conversation with each one.
//
//   GET   ?vendor_id=14  → that thread (and marks it read)
//   GET                  → my threads, newest first
//   POST  { vendor_id, body }
import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabaseServer'
import { validateSession } from '@/lib/validation'
import { notify } from '@/lib/notify'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const clean = (v, max) => String(v ?? '').trim().slice(0, max)

function memberIdOf(claims) {
  const raw = claims?.member_id || claims?.staff_id || claims?.sub || ''
  return String(raw).trim().toUpperCase()
}

async function authMember(req) {
  const session = await validateSession(req, 'member')
  if (!session.valid) return null
  return memberIdOf(session.claims) || null
}

export async function GET(req) {
  try {
    const memberId = await authMember(req)
    if (!memberId) return NextResponse.json({ ok: false, error: 'Please sign in.' }, { status: 401 })
    const url = new URL(req.url)
    const vendorId = Math.trunc(Number(url.searchParams.get('vendor_id') || 0))
    const supabase = createClient()

    if (vendorId > 0) {
      const { data, error } = await supabase
        .from('exhibition_messages')
        .select('id, vendor_id, sender_role, body, created_at')
        .eq('member_id', memberId)
        .eq('vendor_id', vendorId)
        .order('id', { ascending: true })
        .limit(300)
      if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 })
      const { data: vendor } = await supabase
        .from('exhibition_vendors')
        .select('id, name, branch_id')
        .eq('id', vendorId)
        .maybeSingle()
      if (vendor?.branch_id) {
        const { data: branch } = await supabase
          .from('branches')
          .select('name')
          .eq('id', vendor.branch_id)
          .maybeSingle()
        vendor.branch = branch?.name || ''
      }
      return NextResponse.json({
        ok: true,
        vendor: vendor || { id: vendorId, name: `Stand #${vendorId}` },
        messages: data || [],
      })
    }

    const { data, error } = await supabase
      .from('exhibition_messages')
      .select('id, vendor_id, sender_role, body, member_read_at, created_at')
      .eq('member_id', memberId)
      .order('id', { ascending: false })
      .limit(400)
    if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 })

    const threads = new Map()
    for (const m of data || []) {
      if (!threads.has(m.vendor_id)) {
        threads.set(m.vendor_id, {
          vendor_id: m.vendor_id,
          last_body: m.body,
          last_at: m.created_at,
          last_sender: m.sender_role,
          unread: 0,
        })
      }
      const t = threads.get(m.vendor_id)
      if (m.sender_role === 'vendor' && !m.member_read_at) t.unread += 1
    }

    const ids = [...threads.keys()]
    if (ids.length) {
      const { data: vendors } = await supabase
        .from('exhibition_vendors')
        .select('id, name, branch_id')
        .in('id', ids)
      const branchIds = [...new Set((vendors || []).map((v) => Number(v.branch_id)).filter(Boolean))]
      const branchNameById = new Map()
      if (branchIds.length) {
        const { data: branches } = await supabase.from('branches').select('id, name').in('id', branchIds)
        for (const b of branches || []) branchNameById.set(Number(b.id), b.name)
      }
      for (const v of vendors || []) {
        const t = threads.get(Number(v.id))
        if (t) {
          t.vendor_name = v.name || `Stand #${v.id}`
          t.vendor_branch = branchNameById.get(Number(v.branch_id)) || ''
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
    const memberId = await authMember(req)
    if (!memberId) return NextResponse.json({ ok: false, error: 'Please sign in.' }, { status: 401 })
    const body = await req.json().catch(() => ({}))
    const vendorId = Math.trunc(Number(body?.vendor_id || 0))
    const text = clean(body?.body, 2000)
    if (!vendorId || !text) {
      return NextResponse.json({ ok: false, error: 'A stand and a message are required.' }, { status: 400 })
    }

    const supabase = createClient()
    // A member can only start a conversation with a stand they have bought
    // from — that is what makes this a market, not a directory.
    const { data: myLines } = await supabase
      .from('exhibition_order_lines')
      .select('order_id')
      .eq('vendor_id', vendorId)
      .limit(500)
    const orderIds = [...new Set((myLines || []).map((l) => Number(l.order_id)).filter(Boolean))]
    let bought = false
    if (orderIds.length) {
      const { data: orders } = await supabase
        .from('exhibition_orders')
        .select('id')
        .in('id', orderIds)
        .eq('member_id', memberId)
        .limit(1)
      bought = Boolean(orders?.length)
    }
    const { data: existing } = await supabase
      .from('exhibition_messages')
      .select('id')
      .eq('vendor_id', vendorId)
      .eq('member_id', memberId)
      .limit(1)
    if (!bought && !existing?.length) {
      return NextResponse.json({ ok: false, error: 'You can message a stand once you have shopped there.' }, { status: 403 })
    }

    const { data: row, error } = await supabase
      .from('exhibition_messages')
      .insert({ vendor_id: vendorId, member_id: memberId, sender_role: 'member', body: text })
      .select('id, created_at')
      .single()
    if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 })

    await notify(supabase, {
      audience: 'vendor',
      audienceId: String(vendorId),
      kind: 'message',
      title: `New message from ${memberId}`,
      body: text.slice(0, 120),
      href: '/vendor/messages',
      dedupeKey: `message:${row.id}:vendor:${vendorId}`,
    })

    return NextResponse.json({ ok: true, id: row.id, created_at: row.created_at })
  } catch (e) {
    return NextResponse.json({ ok: false, error: e.message || 'Failed to send' }, { status: 500 })
  }
}

export async function PATCH(req) {
  try {
    const memberId = await authMember(req)
    if (!memberId) return NextResponse.json({ ok: false, error: 'Please sign in.' }, { status: 401 })
    const body = await req.json().catch(() => ({}))
    const vendorId = Math.trunc(Number(body?.vendor_id || 0))
    if (!vendorId) return NextResponse.json({ ok: false, error: 'Missing stand' }, { status: 400 })
    const supabase = createClient()
    const { error } = await supabase
      .from('exhibition_messages')
      .update({ member_read_at: new Date().toISOString() })
      .eq('member_id', memberId)
      .eq('vendor_id', vendorId)
      .eq('sender_role', 'vendor')
      .is('member_read_at', null)
    if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 })
    return NextResponse.json({ ok: true })
  } catch (e) {
    return NextResponse.json({ ok: false, error: e.message || 'Failed to mark read' }, { status: 500 })
  }
}
