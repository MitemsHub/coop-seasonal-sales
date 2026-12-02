// scripts/remind-unconfirmed-orders.mjs
// Ask the members whose exhibition orders were approved but never confirmed to
// tap "Confirm receipt".
//
// An approved order is not the end of the sale: until the member confirms, the
// amount stays committed against their facility, so they cannot buy anything
// else — and the order never reaches the confirmed/raffle side of the desk.
//
// Two channels, both of them:
//   1. a row in the member's bell (member_notifications, event confirm-reminder)
//   2. one email per member, listing every order still waiting on them
//
// Dry run by default — it prints who would be written to and the email itself.
//
//   node scripts/remind-unconfirmed-orders.mjs
//   node scripts/remind-unconfirmed-orders.mjs --send
//   node scripts/remind-unconfirmed-orders.mjs --send --only E00076
//   node scripts/remind-unconfirmed-orders.mjs --send --base-url https://sales.cbncoopng.com
//
// Re-running on the same day is a no-op for anyone already reminded today (the
// dedupe key carries the Lagos date). --force ignores that and re-sends.
import dotenv from 'dotenv'
import pg from 'pg'
import nodemailer from 'nodemailer'

dotenv.config({ path: '.env.local' })

const args = process.argv.slice(2)
const has = (flag) => args.includes(flag)
const valueOf = (flag, fallback = '') => {
  const i = args.indexOf(flag)
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback
}

const SEND = has('--send')
const FORCE = has('--force')
const ONLY = valueOf('--only').trim().toUpperCase()
const LIMIT = Math.max(0, Math.trunc(Number(valueOf('--limit', '0')) || 0))
const CYCLE_ARG = Math.trunc(Number(valueOf('--cycle', '0')) || 0)
const BASE_URL = (valueOf('--base-url', process.env.NEXT_PUBLIC_SITE_URL || 'https://sales.cbncoopng.com')).replace(/\/+$/, '')
const RAFFLE_MIN = Number(process.env.EXHIBITION_RAFFLE_MIN_AMOUNT || 1_000_000)

const naira = (v) =>
  `₦${Number(v || 0).toLocaleString('en-NG', { maximumFractionDigits: 0 })}`

const escapeHtml = (v) =>
  String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')

// Names are stored in caps; a greeting in caps reads like a circular.
function firstName(fullName) {
  const first = String(fullName || '').trim().split(/\s+/)[0] || 'there'
  return first.charAt(0).toUpperCase() + first.slice(1).toLowerCase()
}

function longDate(iso) {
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

function lagosDay() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Lagos',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date())
}

function mailer() {
  const port = Number(process.env.SMTP_PORT || 0)
  const secure = String(process.env.SMTP_SECURE || '').toLowerCase() === 'true' || port === 465
  return nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port,
    secure,
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
  })
}

const fromEmail = process.env.SMTP_FROM || process.env.SMTP_USER
const FROM = `CBN Coop Seasonal Sales <${fromEmail}>`

function subjectFor(member, cycle) {
  const many = member.orders.length > 1
  return `Confirm receipt of your exhibition order${many ? 's' : ''}${cycle?.name ? ` — ${cycle.name}` : ''}`
}

function textFor(member, cycle) {
  const closeLine = cycle?.ends_at
    ? `The exhibition closes on ${longDate(cycle.ends_at)}, so please confirm before then.`
    : ''
  const lines = [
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
    `Confirm: ${BASE_URL}/exhibition/orders`,
    `Sign in: ${BASE_URL}/portal`,
    '',
    'If you have not collected the goods yet, please collect them from the stand first.',
    member.raffle ? 'This confirmation also counts towards the raffle draw.' : '',
    '',
    'Need help? customerservice@cbncoopng.com',
    '',
    '© 2026 CBN Coop Seasonal Sales',
  ]
  return lines.join('\n').replace(/\n{3,}/g, '\n\n')
}

function htmlFor(member, cycle) {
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
                    <a href="${escapeHtml(`${BASE_URL}/exhibition/orders`)}" style="display:inline-block;padding:12px 24px;font-size:14px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:10px;">Confirm receipt &rarr;</a>
                  </td>
                </tr>
              </table>
              <p style="margin:0 0 10px;font-size:12px;color:#76706a;line-height:1.6;">
                If you have not collected the goods yet, please collect them from the stand first.
                ${member.raffle ? 'This confirmation also counts towards the raffle draw.' : ''}
              </p>
              <p style="margin:0;font-size:12px;color:#76706a;line-height:1.6;">
                Sign in: <a href="${escapeHtml(`${BASE_URL}/portal`)}" style="color:#1d6746;font-weight:600;text-decoration:none;">${escapeHtml(`${BASE_URL}/portal`)}</a>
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

function inboxCopy(member) {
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

async function main() {
  const missing = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS'].filter((k) => !String(process.env[k] || '').trim())
  if (SEND && missing.length) {
    console.error(`Cannot send: mail is not configured (missing ${missing.join(', ')}).`)
    process.exit(1)
  }

  const db = new pg.Client({ connectionString: process.env.SUPABASE_DB_URL, ssl: false })
  await db.connect()

  try {
    const cycleRes = CYCLE_ARG
      ? await db.query('select id, name, status, starts_at, ends_at from exhibition_cycles where id = $1', [CYCLE_ARG])
      : await db.query(
          `select id, name, status, starts_at, ends_at from exhibition_cycles
           where status = 'active' order by created_at desc limit 1`
        )
    const cycle = cycleRes.rows[0]
    if (!cycle) {
      console.error('No active exhibition cycle found. Pass --cycle <id>.')
      process.exit(1)
    }

    const orderRes = await db.query(
      `select eo.order_id, eo.member_id, eo.total_amount, eo.status, m.full_name, m.email, m.phone
         from exhibition_orders eo
         join members m on m.member_id = eo.member_id
        where eo.cycle_id = $1
          and eo.status = 'Approved'
          and eo.member_confirmed_at is null
        order by eo.member_id, eo.created_at`,
      [cycle.id]
    )

    // Confirmed spend already banked this season, for the raffle line only.
    const confirmedRes = await db.query(
      `select member_id, coalesce(sum(total_amount), 0)::numeric as total
         from exhibition_orders
        where cycle_id = $1 and status = 'Confirmed'
        group by member_id`,
      [cycle.id]
    )
    const confirmedBy = new Map(confirmedRes.rows.map((r) => [r.member_id, Number(r.total)]))

    const byMember = new Map()
    for (const row of orderRes.rows) {
      const id = row.member_id
      if (ONLY && id !== ONLY) continue
      if (!byMember.has(id)) {
        byMember.set(id, {
          member_id: id,
          full_name: row.full_name || '',
          email: String(row.email || '').trim(),
          phone: String(row.phone || '').trim(),
          orders: [],
          total: 0,
        })
      }
      const m = byMember.get(id)
      m.orders.push({ order_id: row.order_id, amount: Number(row.total_amount || 0) })
      m.total += Number(row.total_amount || 0)
    }

    let members = [...byMember.values()].map((m) => ({
      ...m,
      raffle: (confirmedBy.get(m.member_id) || 0) + m.total >= RAFFLE_MIN,
    }))
    if (LIMIT) members = members.slice(0, LIMIT)

    if (!members.length) {
      console.log('Nothing to remind: no approved order is waiting on a member.')
      return
    }

    const day = lagosDay()
    const dedupeFor = (m) => `${m.member_id}:exhibition:confirm-reminder:${cycle.id}:${day}`
    const existing = new Set(
      (
        await db.query(
          `select dedupe_key from member_notifications
            where member_id = any($1) and dedupe_key like $2`,
          [members.map((m) => m.member_id), `%:exhibition:confirm-reminder:${cycle.id}:${day}`]
        )
      ).rows.map((r) => r.dedupe_key)
    )

    const orderCount = members.reduce((n, m) => n + m.orders.length, 0)
    const total = members.reduce((n, m) => n + m.total, 0)
    console.log(`\nCycle: ${cycle.name} (#${cycle.id}) — closes ${cycle.ends_at ? longDate(cycle.ends_at) : 'n/a'}`)
    console.log(`${SEND ? 'SENDING' : 'DRY RUN'} · ${members.length} member(s) · ${orderCount} approved order(s) · ${naira(total)}`)
    console.log(`Already reminded today: ${members.filter((m) => existing.has(dedupeFor(m))).length}`)

    console.table(
      members.slice(0, 12).map((m) => ({
        member_id: m.member_id,
        name: m.full_name,
        orders: m.orders.length,
        amount: naira(m.total),
        email: m.email || '(none)',
      }))
    )
    if (members.length > 12) console.log(`…and ${members.length - 12} more.`)

    if (!SEND) {
      const sample = members.find((m) => m.email) || members[0]
      console.log(`\n──── Sample email to ${sample.member_id} <${sample.email || 'no email'}> ────`)
      console.log(`Subject: ${subjectFor(sample, cycle)}`)
      console.log(textFor(sample, cycle))
      console.log('\nNothing was written or sent. Re-run with --send to deliver.')
      return
    }

    if (missing.length) {
      console.error(`Cannot send: mail is not configured (missing ${missing.join(', ')}).`)
      process.exit(1)
    }
    const transport = mailer()
    // Fail before the first inbox row is written if the mailbox itself is
    // unreachable — otherwise a dead SMTP account leaves 97 members reminded
    // in the bell and nobody mailed, with the dedupe key blocking a re-run.
    try {
      await transport.verify()
    } catch (e) {
      console.error(`SMTP check failed, nothing written: ${e.message}`)
      process.exit(1)
    }
    const sent = []
    const skipped = []
    const failed = []

    for (const member of members) {
      const key = dedupeFor(member)
      if (existing.has(key) && !FORCE) {
        skipped.push(member.member_id)
        continue
      }

      // 1. The bell. A failed email must not lose the in-app reminder, so the
      //    row goes in first; the dedupe key makes a re-run idempotent.
      if (!existing.has(key)) {
        const copy = inboxCopy(member)
        try {
          await db.query(
            `insert into member_notifications (member_id, module, event, order_id, title, message, dedupe_key)
             values ($1, 'exhibition', 'confirm-reminder', $2, $3, $4, $5)`,
            [member.member_id, copy.orderRef, copy.title, copy.message, key]
          )
        } catch (e) {
          console.error(`${member.member_id}: notification failed — ${e.message}`)
        }
      }

      // 2. The mailbox, one member at a time so one bad address cannot stop
      //    the rest of the run.
      if (!member.email) {
        failed.push({ member_id: member.member_id, reason: 'no email address on file' })
        continue
      }
      try {
        await transport.sendMail({
          from: FROM,
          to: member.email,
          subject: subjectFor(member, cycle),
          text: textFor(member, cycle),
          html: htmlFor(member, cycle),
        })
        sent.push({ member_id: member.member_id, email: member.email })
        console.log(`sent ${member.member_id} → ${member.email} (${member.orders.length} order${member.orders.length === 1 ? '' : 's'})`)
      } catch (e) {
        failed.push({ member_id: member.member_id, reason: e.message || 'send failed' })
        console.error(`FAILED ${member.member_id} → ${member.email}: ${e.message}`)
      }
      await new Promise((r) => setTimeout(r, 700))
    }

    console.log(`\nSent: ${sent.length} · Skipped (already reminded today): ${skipped.length} · Failed: ${failed.length}`)
    if (failed.length) {
      console.table(failed)
      process.exitCode = 1
    }
  } finally {
    await db.end()
  }
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
