// app/api/admin/exhibition/orders/remind-unconfirmed/route.js
// The Approved desk's "Remind unconfirmed" button.
//   GET  /api/admin/exhibition/orders/remind-unconfirmed?cycle_id=
//        → who would be reminded, so the desk can see the list before sending
//   POST { cycle_id, member_id }
//        → one member: a bell row + the email
//
// One member per request on purpose. Ninety-seven emails in a single call would
// sit close to the function's time limit and lose everything if the last one
// failed; the button walks the list instead, four seconds apart, and each
// member is finished when their request returns.
//
// The wording and the dedupe key live in lib/exhibitionConfirmReminder.js —
// the same module the CLI script uses — so the two senders cannot drift.
import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabaseServer'
import { validateSession } from '@/lib/validation'
import {
  REMINDER_INTERVAL_MS,
  buildReminder,
  groupUnconfirmed,
  lagosDay,
  reminderDedupeKey,
  sendReminderEmail,
} from '@/lib/exhibitionConfirmReminder'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const CYCLE_COLS = 'id, name, status, starts_at, ends_at'

async function resolveCycle(supabase, cycleId) {
  if (cycleId > 0) {
    const { data } = await supabase.from('exhibition_cycles').select(CYCLE_COLS).eq('id', cycleId).maybeSingle()
    return data || null
  }
  const { data } = await supabase
    .from('exhibition_cycles')
    .select(CYCLE_COLS)
    .eq('status', 'active')
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  return data || null
}

/** The orders still waiting on a member, with the member's name and address. */
async function loadWaiting(supabase, cycleId, memberId = '') {
  let q = supabase
    .from('exhibition_orders')
    .select('order_id, member_id, total_amount')
    .eq('cycle_id', cycleId)
    .eq('status', 'Approved')
    .is('member_confirmed_at', null)
  if (memberId) q = q.eq('member_id', memberId)
  const { data: orders, error } = await q
  if (error) return { error }

  const ids = [...new Set((orders || []).map((o) => String(o.member_id || '').trim().toUpperCase()).filter(Boolean))]
  if (!ids.length) return { orders: [], members: [] }

  const [{ data: people, error: pErr }, { data: confirmed }] = await Promise.all([
    supabase.from('members').select('member_id, full_name, email').in('member_id', ids),
    supabase
      .from('exhibition_orders')
      .select('member_id, total_amount')
      .eq('cycle_id', cycleId)
      .eq('status', 'Confirmed')
      .in('member_id', ids),
  ])
  if (pErr) return { error: pErr }

  const byId = new Map((people || []).map((p) => [String(p.member_id).trim().toUpperCase(), p]))
  const confirmedBy = new Map()
  for (const c of confirmed || []) {
    const key = String(c.member_id || '').trim().toUpperCase()
    confirmedBy.set(key, (confirmedBy.get(key) || 0) + Number(c.total_amount || 0))
  }

  return {
    orders: orders || [],
    members: (orders || []).map((o) => ({
      ...o,
      full_name: byId.get(String(o.member_id).trim().toUpperCase())?.full_name || '',
      email: byId.get(String(o.member_id).trim().toUpperCase())?.email || '',
    })),
    confirmedBy,
  }
}

export async function GET(request) {
  const session = await validateSession(request, 'admin')
  if (!session.valid) return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 })

  try {
    const { searchParams } = new URL(request.url)
    const cycleId = Math.trunc(Number(searchParams.get('cycle_id') || 0))
    const supabase = createClient()

    const cycle = await resolveCycle(supabase, cycleId)
    if (!cycle) return NextResponse.json({ ok: false, error: 'No exhibition season to remind for' }, { status: 404 })

    const loaded = await loadWaiting(supabase, Number(cycle.id))
    if (loaded.error) return NextResponse.json({ ok: false, error: loaded.error.message }, { status: 500 })

    const members = groupUnconfirmed(loaded.members, { confirmedBy: loaded.confirmedBy })

    const day = lagosDay()
    let sentToday = []
    if (members.length) {
      const { data } = await supabase
        .from('member_notifications')
        .select('member_id')
        .in('member_id', members.map((m) => m.member_id))
        .like('dedupe_key', `%:exhibition:confirm-reminder:${Number(cycle.id)}:${day}`)
      sentToday = data || []
    }
    const reminded = new Set(sentToday.map((r) => String(r.member_id).trim().toUpperCase()))

    const rows = members.map((m) => ({
      member_id: m.member_id,
      full_name: m.full_name,
      orders: m.orders.length,
      amount: m.total,
      email_present: Boolean(m.email),
      reminded_today: reminded.has(m.member_id),
    }))

    return NextResponse.json({
      ok: true,
      cycle: { id: Number(cycle.id), name: cycle.name || '', ends_at: cycle.ends_at || null },
      interval_ms: REMINDER_INTERVAL_MS,
      members: rows,
      total_members: rows.length,
      total_orders: rows.reduce((n, r) => n + r.orders, 0),
      total_amount: rows.reduce((n, r) => n + r.amount, 0),
      to_send: rows.filter((r) => !r.reminded_today).length,
      reminded_today: rows.filter((r) => r.reminded_today).length,
      missing_email: rows.filter((r) => !r.email_present).length,
    })
  } catch (e) {
    return NextResponse.json({ ok: false, error: e.message || 'Failed to load the reminder list' }, { status: 500 })
  }
}

export async function POST(request) {
  const session = await validateSession(request, 'admin')
  if (!session.valid) return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 })

  try {
    const body = await request.json().catch(() => ({}))
    const cycleId = Math.trunc(Number(body?.cycle_id || 0))
    const memberId = String(body?.member_id || '').trim().toUpperCase()
    if (!cycleId || !memberId) {
      return NextResponse.json({ ok: false, error: 'cycle_id and member_id are required' }, { status: 400 })
    }

    const supabase = createClient()

    const cycle = await resolveCycle(supabase, cycleId)
    if (!cycle) return NextResponse.json({ ok: false, error: 'Exhibition season not found' }, { status: 404 })

    // Only a member who really is waiting on a confirmation can be reminded —
    // the button sends body ids, and a body is not evidence.
    const loaded = await loadWaiting(supabase, cycleId, memberId)
    if (loaded.error) return NextResponse.json({ ok: false, error: loaded.error.message }, { status: 500 })
    const members = groupUnconfirmed(loaded.members, { confirmedBy: loaded.confirmedBy })
    const member = members.find((m) => m.member_id === memberId)
    if (!member) {
      return NextResponse.json(
        { ok: false, error: 'No approved order is waiting on this member.' },
        { status: 409 }
      )
    }

    const baseUrl = (String(process.env.NEXT_PUBLIC_SITE_URL || '').trim() || new URL(request.url).origin).replace(/\/+$/, '')
    const mail = buildReminder(member, cycle, baseUrl)
    const dedupeKey = reminderDedupeKey(memberId, cycleId)

    // The bell first: a mailbox failure must still leave the member a note, and
    // the unique dedupe key is what stops a second click double-writing.
    let already = false
    const { error: insErr } = await supabase.from('member_notifications').insert({
      member_id: memberId,
      module: 'exhibition',
      event: 'confirm-reminder',
      order_id: mail.orderRef,
      title: mail.title,
      message: mail.message,
      dedupe_key: dedupeKey,
    })
    if (insErr) {
      const duplicate = String(insErr.code || '') === '23505' || /duplicate/i.test(insErr.message || '')
      if (!duplicate) return NextResponse.json({ ok: false, error: insErr.message }, { status: 500 })
      already = true
    }

    if (!member.email) {
      return NextResponse.json({
        ok: true,
        member_id: memberId,
        notified: true,
        emailed: false,
        already,
        reason: 'No email address on file',
      })
    }

    try {
      await sendReminderEmail({ to: member.email, member, cycle, baseUrl })
    } catch (e) {
      return NextResponse.json(
        { ok: false, error: e.message || 'The email could not be sent', notified: true, member_id: memberId },
        { status: 502 }
      )
    }

    return NextResponse.json({
      ok: true,
      member_id: memberId,
      notified: true,
      emailed: true,
      email: member.email,
      already,
    })
  } catch (e) {
    return NextResponse.json({ ok: false, error: e.message || 'Failed to send the reminder' }, { status: 500 })
  }
}
