// scripts/repair-order-totals.mjs
// One-off repair for the bulk item removals whose order totals were never
// written: the PATCH carried orders.total_qty, a column the live food schema
// does not have, so PostgREST rejected the whole update (lines were already
// deleted by then). The audit row each removal wrote holds the total it meant
// to apply, so this script reapplies exactly that — and only where the order
// still shows the pre-removal total, which proves nothing else has moved since.
//
//   node scripts/repair-order-totals.mjs          # dry run, prints the plan
//   node scripts/repair-order-totals.mjs --apply  # writes the totals
//
// Needs SUPABASE_DB_URL. Safe to run more than once: a repaired order no
// longer matches its pre-removal total, so it drops out of the plan.
import pg from 'pg'

const apply = process.argv.includes('--apply')
const client = new pg.Client({
  connectionString: process.env.SUPABASE_DB_URL,
  ssl: { rejectUnauthorized: false },
})
await client.connect()

const { rows } = await client.query(`
  select a.order_id,
         a.detail,
         a.created_at,
         o.status,
         o.total_amount
  from audit_log a
  join orders o on o.order_id = a.order_id
  where a.action = 'remove_items'
    and a.detail ? 'new_total'
  order by a.created_at
`)

const plan = []
for (const row of rows) {
  const detail = row.detail || {}
  const previous = Number(detail.previous_total)
  const next = Number(detail.new_total)
  const current = Number(row.total_amount)
  if (!Number.isFinite(next)) continue
  if (current !== previous) continue // already repaired, or changed since
  if (Math.round(current) === Math.round(next)) continue

  const cancelled = Boolean(detail.order_cancelled)
  plan.push({
    order_id: row.order_id,
    at: row.created_at,
    current,
    next: cancelled ? 0 : next,
    status: row.status,
    cancel: cancelled && row.status !== 'Cancelled',
  })
}

if (!plan.length) {
  console.log('Nothing to repair — no order still carries its pre-removal total.')
  await client.end()
  process.exit(0)
}

console.log(`${apply ? 'Repairing' : 'Would repair'} ${plan.length} order(s):`)
for (const p of plan) {
  console.log(
    `  order ${p.order_id}: total ${p.current} -> ${p.next}` +
      (p.cancel ? `, status ${p.status} -> Cancelled` : '')
  )
}

if (apply) {
  for (const p of plan) {
    if (p.cancel) {
      await client.query(
        `update orders set status = 'Cancelled', total_amount = 0, updated_at = now() where order_id = $1`,
        [p.order_id]
      )
    } else {
      await client.query(`update orders set total_amount = $2, updated_at = now() where order_id = $1`, [
        p.order_id,
        p.next,
      ])
    }
  }
  console.log(`Applied ${plan.length} order update(s).`)
} else {
  console.log('Dry run — pass --apply to write these totals.')
}

await client.end()
