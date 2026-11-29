// lib/exhibitionOrderNotify.js
// Who hears about an exhibition order, and when.
//
//   placed     → the admin desk (something to approve)
//   approved   → every stand in the order, and the member (goods to collect)
//   confirmed  → every stand in the order, and the admin desk
//   raffle     → the member who earned a ticket, and the admin desk
//
// The member also gets the status toasts the portal watcher already fires;
// these rows are what the desks see when the toast is long gone, and the
// raffle ticket, which is not a status change.
//
// Every write is deduped by key, so a retried request says nothing twice.
import { notify, vendorsForOrders } from './notify'

export const RAFFLE_MIN_AMOUNT = Number(process.env.EXHIBITION_RAFFLE_MIN_AMOUNT || 1_000_000)

const money = (n) => `₦${Number(n || 0).toLocaleString('en-NG')}`

function orderLabel(row) {
  return String(row?.order_id || row?.id || '').trim()
}

// 1. A vendor or a member has just raised an order — the admin has to approve it.
export async function notifyOrderPending(supabase, rows) {
  for (const row of rows || []) {
    const id = orderLabel(row)
    if (!id) continue
    await notify(supabase, {
      audience: 'admin',
      kind: 'order-pending',
      title: `Order ${id} is waiting for approval`,
      body: `${row.member_id || 'A member'}${row.total ? ` · ${money(row.total)}` : ''}`,
      href: '/admin/exhibition/pending',
      dedupeKey: `order:${id}:pending:admin`,
    })
  }
}

// 2. The admin approved it — the stand prepares the goods, the member collects.
export async function notifyOrderApproved(supabase, rows) {
  const byOrder = await vendorsForOrders(supabase, (rows || []).map((r) => r.id))
  for (const row of rows || []) {
    const id = orderLabel(row)
    if (!id) continue
    const vendors = byOrder.get(Number(row.id)) || new Set()
    for (const vendorId of vendors) {
      await notify(supabase, {
        audience: 'vendor',
        audienceId: String(vendorId),
        kind: 'order-approved',
        title: `Order ${id} was approved`,
        body: 'Prepare it: the member has been told to collect.',
        href: '/vendor/orders',
        dedupeKey: `order:${id}:approved:vendor:${vendorId}`,
      })
    }
    if (row.member_id) {
      await notify(supabase, {
        audience: 'member',
        audienceId: String(row.member_id).toUpperCase(),
        kind: 'order-approved',
        title: `Order ${id} is approved`,
        body: 'Your invoice is approved — collect your goods from the stand.',
        href: '/exhibition/orders',
        dedupeKey: `order:${id}:approved:member:${row.member_id}`,
      })
    }
  }
}

// 3. The member (or the desk on their behalf) confirmed receipt.
export async function notifyOrderConfirmed(supabase, rows) {
  const byOrder = await vendorsForOrders(supabase, (rows || []).map((r) => r.id))
  for (const row of rows || []) {
    const id = orderLabel(row)
    if (!id) continue
    const vendors = byOrder.get(Number(row.id)) || new Set()
    for (const vendorId of vendors) {
      await notify(supabase, {
        audience: 'vendor',
        audienceId: String(vendorId),
        kind: 'order-confirmed',
        title: `Order ${id} was confirmed`,
        body: `${row.member_id || 'The member'} confirmed receipt.`,
        href: '/vendor/orders',
        dedupeKey: `order:${id}:confirmed:vendor:${vendorId}`,
      })
    }
    await notify(supabase, {
      audience: 'admin',
      kind: 'order-confirmed',
      title: `Order ${id} was confirmed`,
      body: `${row.member_id || 'A member'} confirmed receipt.`,
      href: '/admin/exhibition/confirmed',
      dedupeKey: `order:${id}:confirmed:admin`,
    })
  }
}

// 4. Confirming can earn a raffle ticket. Eligibility is the same rule the
//    raffle page uses: confirmed spend in the season at or above the threshold.
export async function notifyRaffleIfEligible(supabase, { memberId, cycleId, orderId }) {
  const member = String(memberId || '').toUpperCase()
  if (!member || !cycleId) return { eligible: false }

  let total = 0
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase
      .from('exhibition_orders')
      .select('total_amount')
      .eq('member_id', memberId)
      .eq('cycle_id', cycleId)
      .eq('status', 'Confirmed')
      .range(from, from + 999)
    if (error) {
      console.error('raffle eligibility sum failed:', error.message)
      return { eligible: false }
    }
    total += (data || []).reduce((sum, r) => sum + Number(r.total_amount || 0), 0)
    if (!data || data.length < 1000) break
  }

  if (total < RAFFLE_MIN_AMOUNT) return { eligible: false, total }

  const tag = `raffle:${cycleId}:${member}`
  const title = 'You earned a raffle ticket'
  const message = `Your confirmed exhibition spend reached ${money(total)}. Your raffle ticket is in the draw.`

  // The member's bell (member_notifications) is what they can look back at.
  try {
    await supabase.from('member_notifications').insert({
      member_id: member,
      module: 'exhibition',
      event: 'raffle',
      order_id: String(orderId || tag),
      title,
      message,
      dedupe_key: `${tag}:member`,
    })
  } catch (e) {
    console.error('raffle member notification failed:', e?.message || e)
  }

  await notify(supabase, {
    audience: 'member',
    audienceId: member,
    kind: 'raffle',
    title,
    body: message,
    href: '/exhibition/orders',
    dedupeKey: `${tag}:member:inbox`,
  })
  await notify(supabase, {
    audience: 'admin',
    kind: 'raffle',
    title: `${member} earned a raffle ticket`,
    body: `Confirmed spend ${money(total)} — eligible for the draw.`,
    href: '/admin/exhibition/raffle',
    dedupeKey: `${tag}:admin`,
  })

  return { eligible: true, total }
}
