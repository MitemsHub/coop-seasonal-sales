// lib/exhibitionConfirmReminder.js
// One copy of the "you still have not confirmed" reminder: who it goes to, the
// bell row, and the email itself.
//
// Both senders use it — scripts/remind-unconfirmed-orders.mjs and the Approved
// desk's button — so a season cannot be nudged in two different voices, and the
// wording is fixed in one place when the flow changes.
//
// An approved order is not a closed sale: until the member taps "Confirm
// receipt", the amount stays committed against their facility and they cannot
// buy again.
// Explicit extension: the CLI script loads this module in plain Node as well as
// through Next, and Node's ESM resolver does not guess ".js".
import { createMailTransport, fromAddress } from './mailTransport.js'

export const RAFFLE_MIN_AMOUNT = Number(process.env.EXHIBITION_RAFFLE_MIN_AMOUNT || 1_000_000)

// One member at a time, four seconds apart. The mailbox allows 500 messages an
// hour and a season's unconfirmed list is under a hundred, so a full run fits
// the budget twice over; the dedupe key is per member per day, so clicking the
// button again cannot mail anyone twice.
export const REMINDER_INTERVAL_MS = 4_000

export const naira = (v) => `₦${Number(v || 0).toLocaleString('en-NG', { maximumFractionDigits: 0 })}`

const escapeHtml = (v) =>
  String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')

// Names are stored in caps; a greeting in caps reads like a circular.
export function firstName(fullName) {
  const first = String(fullName || '').trim().split(/\s+/)[0] || 'there'
  return first.charAt(0).toUpperCase() + first.slice(1).toLowerCase()
}

export function longDate(iso) {
  if (!iso) return ''
  try {
    return new Date(iso).toLocaleDateString('en-GB', {
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      timeZone: 'Africa/Lagos',
    })
  } catch {
    return ''
  }
}

/** The desk's day, so "reminded today" flips at Lagos midnight, not UTC. */
export function lagosDay() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Lagos',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date())
}

export function reminderDedupeKey(memberId, cycleId, day = lagosDay()) {
  return `${String(memberId || '').toUpperCase()}:exhibition:confirm-reminder:${Number(cycleId)}:${day}`
}

/**
 * Group the orders still waiting on a member into one row per member, with the
 * total they are holding and whether confirming would reach the raffle.
 *
 * @param {Array<{order_id:string, member_id:string, total_amount:number|string, full_name?:string, email?:string}>} rows
 * @param {{confirmedBy?: Map<string, number>, only?: string, raffleMin?: number}} [opts]
 */
export function groupUnconfirmed(rows, { confirmedBy = new Map(), only = '', raffleMin = RAFFLE_MIN_AMOUNT } = {}) {
  const byMember = new Map()
  for (const row of rows || []) {
    const memberId = String(row.member_id || '').trim().toUpperCase()
    if (!memberId) continue
    if (only && memberId !== String(only).toUpperCase()) continue
    if (!byMember.has(memberId)) {
      byMember.set(memberId, {
        member_id: memberId,
        full_name: row.full_name || '',
        email: String(row.email || '').trim(),
        orders: [],
        total: 0,
      })
    }
    const member = byMember.get(memberId)
    member.orders.push({ order_id: row.order_id, amount: Number(row.total_amount || 0) })
    member.total += Number(row.total_amount || 0)
  }
  return [...byMember.values()]
    .map((member) => ({
      ...member,
      raffle: (confirmedBy.get(member.member_id) || 0) + member.total >= raffleMin,
    }))
    .sort((a, b) => a.member_id.localeCompare(b.member_id))
}

/** The bell row for a member: one line, inside the 300 characters the inbox keeps. */
export function inboxCopy(member) {
  if (member.orders.length === 1) {
    const o = member.orders[0]
    return {
      title: 'Confirm receipt of your order',
      message: `Order ${o.order_id} (${naira(o.amount)}) is approved and ready. Confirm receipt in your portal once you have the goods.`,
      orderRef: String(o.order_id),
    }
  }
  return {
    title: 'Confirm receipt of your orders',
    message: `${member.orders.length} exhibition orders (${naira(member.total)}) are approved and ready. Confirm receipt in your portal once you have the goods.`,
    orderRef: `${member.orders[0].order_id}+${member.orders.length - 1}`,
  }
}

export function reminderSubject(member, cycle) {
  const many = member.orders.length > 1
  return `Confirm receipt of your exhibition order${many ? 's' : ''}${cycle?.name ? ` — ${cycle.name}` : ''}`
}

export function reminderText(member, cycle, baseUrl) {
  const closeLine = cycle?.ends_at
    ? `The exhibition closes on ${longDate(cycle.ends_at)}, so please confirm before then.`
    : ''
  return [
    `Hello ${firstName(member.full_name)},`,
    '',
    member.orders.length === 1
      ? `Your exhibition order ${member.orders[0].order_id} was approved and is ready for collection, but you have not confirmed receipt yet.`
      : `You have ${member.orders.length} exhibition orders approved and ready for collection, but you have not confirmed receipt yet.`,
    '',
    ...member.orders.map((o) => `  ${o.order_id} · ${naira(o.amount)}`),
    `  Total: ${naira(member.total)}`,
    '',
    'When the goods are in your hands, sign in and tap "Confirm receipt" on the order.',
    'Confirming closes the order and releases the amount it is holding, so you can keep shopping.',
    closeLine,
    '',
    `Confirm: ${baseUrl}/exhibition/orders`,
    `Sign in: ${baseUrl}/portal`,
    '',
    'If you have not collected the goods yet, please collect them from the stand first.',
    member.raffle ? 'This confirmation also counts towards the raffle draw.' : '',
    '',
    'Need help? customerservice@cbncoopng.com',
    '',
    '© 2026 CBN Coop Seasonal Sales',
  ]
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
}

export function reminderHtml(member, cycle, baseUrl) {
  const name = escapeHtml(firstName(member.full_name))
  const rows = member.orders
    .map(
      (o) => `<tr>
        <td style="padding:8px 0;font-size:13px;color:#141414;border-bottom:1px solid #f0efec;">${escapeHtml(o.order_id)}</td>
        <td style="padding:8px 0;font-size:13px;color:#141414;text-align:right;border-bottom:1px solid #f0efec;">${escapeHtml(naira(o.amount))}</td>
      </tr>`
    )
    .join('')
  const closeLine = cycle?.ends_at
    ? `<p style="margin:0 0 18px;font-size:13px;color:#57534e;line-height:1.6;">The exhibition closes on <strong style="color:#141414;">${escapeHtml(longDate(cycle.ends_at))}</strong>, so please confirm before then.</p>`
    : ''
  return `<!doctype html>
<html lang="en">
<body style="margin:0;padding:0;background-color:#fafaf9;font-family:'Segoe UI',Roboto,Helvetica,Arial,sans-serif;-webkit-font-smoothing:antialiased;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#fafaf9;">
    <tr>
      <td align="center" style="padding:40px 16px 56px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:480px;background-color:#ffffff;border:1px solid #e7e5e1;border-radius:16px;overflow:hidden;">
          <tr>
            <td style="background-color:#1d6746;padding:28px 32px;text-align:center;">
              <h1 style="margin:0;font-size:19px;font-weight:650;color:#ffffff;line-height:1.2;">CBN Coop Seasonal Sales</h1>
              <p style="margin:6px 0 0;font-size:11px;font-weight:500;letter-spacing:0.05em;text-transform:uppercase;color:rgba(255,255,255,0.75);">${escapeHtml(cycle?.name || 'Coop Exhibition')}</p>
            </td>
          </tr>
          <tr>
            <td style="padding:30px 32px 24px;">
              <p style="margin:0 0 14px;font-size:15px;font-weight:600;color:#141414;">Hello ${name},</p>
              <p style="margin:0 0 18px;font-size:14px;color:#57534e;line-height:1.6;">
                ${member.orders.length === 1
                  ? `Your exhibition order <strong style="color:#141414;">${escapeHtml(member.orders[0].order_id)}</strong> was approved and is ready for collection, but you have not confirmed receipt yet.`
                  : `You have <strong style="color:#141414;">${member.orders.length} exhibition orders</strong> approved and ready for collection, but you have not confirmed receipt yet.`}
              </p>
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f5f4f2;border:1px solid #e7e5e1;border-radius:12px;margin:0 0 22px;">
                <tr><td style="padding:16px 18px;">
                  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                    ${rows}
                    <tr>
                      <td style="padding:10px 0 0;font-size:13px;font-weight:700;color:#141414;">Total</td>
                      <td style="padding:10px 0 0;font-size:13px;font-weight:700;color:#141414;text-align:right;">${escapeHtml(naira(member.total))}</td>
                    </tr>
                  </table>
                </td></tr>
              </table>
              <p style="margin:0 0 18px;font-size:14px;color:#57534e;line-height:1.6;">
                When the goods are in your hands, sign in and tap <strong style="color:#141414;">Confirm receipt</strong> on the order. Confirming closes it and releases the amount it is holding, so you can keep shopping.
              </p>
              ${closeLine}
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 auto 20px;">
                <tr>
                  <td style="background-color:#1d6746;border-radius:10px;text-align:center;">
                    <a href="${escapeHtml(`${baseUrl}/exhibition/orders`)}" style="display:inline-block;padding:12px 24px;font-size:14px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:10px;">Confirm receipt &rarr;</a>
                  </td>
                </tr>
              </table>
              <p style="margin:0 0 10px;font-size:12px;color:#76706a;line-height:1.6;">
                If you have not collected the goods yet, please collect them from the stand first.
                ${member.raffle ? 'This confirmation also counts towards the raffle draw.' : ''}
              </p>
              <p style="margin:0;font-size:12px;color:#76706a;line-height:1.6;">
                Sign in: <a href="${escapeHtml(`${baseUrl}/portal`)}" style="color:#1d6746;font-weight:600;text-decoration:none;">${escapeHtml(`${baseUrl}/portal`)}</a>
              </p>
            </td>
          </tr>
          <tr><td style="padding:0 32px;"><div style="border-top:1px solid #e7e5e1;"></div></td></tr>
          <tr>
            <td style="padding:18px 32px 26px;text-align:center;">
              <p style="margin:0 0 4px;font-size:12px;color:#76706a;">&copy; 2026 CBN Coop Seasonal Sales</p>
              <p style="margin:0;font-size:12px;color:#76706a;">Need help? <a href="mailto:customerservice@cbncoopng.com" style="color:#1d6746;font-weight:600;text-decoration:none;">customerservice@cbncoopng.com</a></p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`
}

/** Everything the two senders need to write one reminder, built in one place. */
export function buildReminder(member, cycle, baseUrl) {
  return {
    ...inboxCopy(member),
    subject: reminderSubject(member, cycle),
    text: reminderText(member, cycle, baseUrl),
    html: reminderHtml(member, cycle, baseUrl),
  }
}

export async function sendReminderEmail({ to, member, cycle, baseUrl, transport }) {
  const mailer = transport || createMailTransport()
  const mail = buildReminder(member, cycle, baseUrl)
  await mailer.sendMail({
    from: `CBN Coop Seasonal Sales <${fromAddress()}>`,
    to,
    subject: mail.subject,
    text: mail.text,
    html: mail.html,
  })
}
