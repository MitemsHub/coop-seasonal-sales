// app/api/admin/exhibition/raffle/notify/route.js
//   POST /api/admin/exhibition/raffle/notify
//        { cycle_id, member_id, amount?, orders?, note?, to? }
//
// Emails the raffle winner. The desk presses it after the wheel settles (or
// later, from a recorded draw), so a winner can be congratulated without the
// admin copying addresses out of the members table.
//
// The address is the member's own email on file (alternative_email as a
// fallback); `to` exists so the desk can correct a typo'd address or reach a
// winner whose account has none. Nothing is sent unless an admin asks.
import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabaseServer'
import { validateSession } from '@/lib/validation'
import { isMailConfigured, missingMailConfig, sendRaffleWinnerEmail } from '@/lib/raffleWinnerMail'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

function cleanMemberId(v) {
  return String(v ?? '').trim().toUpperCase().slice(0, 40)
}

function maskEmail(address) {
  const [user, domain] = String(address || '').split('@')
  if (!domain) return address
  const head = user.slice(0, 2)
  return `${head}${'•'.repeat(Math.max(2, user.length - 2))}@${domain}`
}

export async function POST(request) {
  const session = await validateSession(request, 'admin')
  if (!session.valid) return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 })

  try {
    const body = await request.json().catch(() => ({}))
    const cycleId = Math.trunc(Number(body?.cycle_id || 0))
    const memberId = cleanMemberId(body?.member_id)
    const override = String(body?.to || '').trim()
    if (!cycleId) return NextResponse.json({ ok: false, error: 'cycle_id is required' }, { status: 400 })
    if (!memberId) return NextResponse.json({ ok: false, error: 'member_id is required' }, { status: 400 })
    if (override && !EMAIL_RE.test(override)) {
      return NextResponse.json({ ok: false, error: 'That is not a valid email address' }, { status: 400 })
    }

    const supabase = createClient()
    const { data: cycle, error: cycleError } = await supabase
      .from('exhibition_cycles')
      .select('id, name, code')
      .eq('id', cycleId)
      .maybeSingle()
    if (cycleError) return NextResponse.json({ ok: false, error: cycleError.message }, { status: 500 })
    if (!cycle) return NextResponse.json({ ok: false, error: 'Season not found' }, { status: 404 })

    const { data: member, error: memberError } = await supabase
      .from('members')
      .select('member_id, full_name, email, alternative_email')
      .eq('member_id', memberId)
      .maybeSingle()
    if (memberError) return NextResponse.json({ ok: false, error: memberError.message }, { status: 500 })
    if (!member) return NextResponse.json({ ok: false, error: 'Member not found' }, { status: 404 })

    const stored = String(member.email || '').trim() || String(member.alternative_email || '').trim()
    const to = override || stored
    if (!to) {
      return NextResponse.json(
        { ok: false, error: `No email address on file for ${memberId}. Add one to the member, or send to another address.` },
        { status: 400 }
      )
    }
    if (!EMAIL_RE.test(to)) {
      return NextResponse.json(
        { ok: false, error: `The address on file for ${memberId} looks wrong (${to}). Send to another address instead.` },
        { status: 400 }
      )
    }

    if (!isMailConfigured()) {
      return NextResponse.json(
        { ok: false, error: `Email is not configured. Missing ${missingMailConfig().join(', ')}.` },
        { status: 503 }
      )
    }

    const note = String(body?.note || '').trim().slice(0, 600)
    const amount = Number(body?.amount)
    const orders = Number(body?.orders)

    await sendRaffleWinnerEmail({
      to,
      memberName: member.full_name || memberId,
      memberId,
      cycleName: cycle.name || cycle.code || '',
      amount: Number.isFinite(amount) && amount >= 0 ? amount : 0,
      orders: Number.isFinite(orders) && orders >= 0 ? Math.trunc(orders) : 0,
      note,
    })

    return NextResponse.json({
      ok: true,
      sent_to: maskEmail(to),
      member_name: member.full_name || '',
      sent_at: new Date().toISOString(),
    })
  } catch (e) {
    const message = String(e?.message || 'Failed to email the winner')
    return NextResponse.json({ ok: false, error: message }, { status: 500 })
  }
}
