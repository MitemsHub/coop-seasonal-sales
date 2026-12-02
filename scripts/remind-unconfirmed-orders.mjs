// scripts/remind-unconfirmed-orders.mjs
// Ask the members whose exhibition orders were approved but never confirmed to
// tap "Confirm receipt".
//
// An approved order is not the end of the sale: until the member confirms, the
// amount stays committed against their facility, so they cannot buy anything
// else — and the order never reaches the confirmed/raffle side of the desk.
//
// The wording, the bell row and the email come from
// lib/exhibitionConfirmReminder.js, which the Approved desk's button also uses.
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
//
// Counts run at a few seconds each: the mailbox allows 500 messages an hour, so
// keep a full season's run (under a hundred) as one pass.
import dotenv from 'dotenv'
import pg from 'pg'
import {
  REMINDER_INTERVAL_MS,
  buildReminder,
  groupUnconfirmed,
  lagosDay,
  reminderDedupeKey,
  sendReminderEmail,
} from '../lib/exhibitionConfirmReminder.js'
import { missingMailConfig } from '../lib/mailTransport.js'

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
const naira = (v) => `₦${Number(v || 0).toLocaleString('en-NG', { maximumFractionDigits: 0 })}`

async function main() {
  const missing = missingMailConfig()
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
      `select eo.order_id, eo.member_id, eo.total_amount, m.full_name, m.email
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

    let members = groupUnconfirmed(orderRes.rows, { confirmedBy, only: ONLY })
    if (LIMIT) members = members.slice(0, LIMIT)

    if (!members.length) {
      console.log('Nothing to remind: no approved order is waiting on a member.')
      return
    }

    const day = lagosDay()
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
    console.log(`\nCycle: ${cycle.name} (#${cycle.id}) — closes ${cycle.ends_at ? new Date(cycle.ends_at).toDateString() : 'n/a'}`)
    console.log(`${SEND ? 'SENDING' : 'DRY RUN'} · ${members.length} member(s) · ${orderCount} approved order(s) · ${naira(total)}`)
    console.log(`Already reminded today: ${members.filter((m) => existing.has(reminderDedupeKey(m.member_id, cycle.id, day))).length}`)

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
      const mail = buildReminder(sample, cycle, BASE_URL)
      console.log(`\n──── Sample email to ${sample.member_id} <${sample.email || 'no email'}> ────`)
      console.log(`Subject: ${mail.subject}`)
      console.log(mail.text)
      console.log('\nNothing was written or sent. Re-run with --send to deliver.')
      return
    }

    const sent = []
    const skipped = []
    const failed = []

    for (const member of members) {
      const key = reminderDedupeKey(member.member_id, cycle.id, day)
      if (existing.has(key) && !FORCE) {
        skipped.push(member.member_id)
        continue
      }

      // 1. The bell. A failed email must not lose the in-app reminder, so the
      //    row goes in first; the dedupe key makes a re-run idempotent.
      if (!existing.has(key)) {
        const copy = buildReminder(member, cycle, BASE_URL)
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
        await sendReminderEmail({ to: member.email, member, cycle, baseUrl: BASE_URL })
        sent.push({ member_id: member.member_id, email: member.email })
        console.log(`sent ${member.member_id} → ${member.email} (${member.orders.length} order${member.orders.length === 1 ? '' : 's'})`)
      } catch (e) {
        failed.push({ member_id: member.member_id, reason: e.message || 'send failed' })
        console.error(`FAILED ${member.member_id} → ${member.email}: ${e.message}`)
      }
      await new Promise((r) => setTimeout(r, REMINDER_INTERVAL_MS))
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
