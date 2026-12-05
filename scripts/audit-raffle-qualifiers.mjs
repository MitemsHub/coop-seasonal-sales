// scripts/audit-raffle-qualifiers.mjs — READ-ONLY.
// The desk question: the raffle page says N members qualify for a ticket at a
// given amount. Is that really every ticket holder, or is somebody being
// dropped on the way?
//
// It rebuilds the list the way /api/admin/exhibition/raffle does (confirmed
// orders in the season, qualifying spend = sum of order-line amounts) and then
// checks the places that could swallow a member:
//   • order statuses the exact-match filter does not match
//   • orders whose lines are missing or sum to zero (the fallback then reads
//     total_amount, which carries loan interest, or counts zero)
//   • members whose order rows carry a blank or unknown member_id
//   • member_id stored with stray case/whitespace, which would split one member
//     into two tickets
import pg from 'pg'
import dotenv from 'dotenv'
dotenv.config({ path: '.env.local' })
const pool = new pg.Pool({
  connectionString: process.env.SUPABASE_DB_URL,
  ssl: /(localhost|127\.0\.0\.1)/.test(process.env.SUPABASE_DB_URL || '') ? false : { rejectUnauthorized: false },
  max: 2, connectionTimeoutMillis: 20000, statement_timeout: 60000,
})
const q = async (sql, params = []) => (await pool.query(sql, params)).rows
const money = (n) => '₦' + Number(n || 0).toLocaleString('en-NG', { maximumFractionDigits: 2 })

const MIN = Number(process.argv[2] || 1000000)

const [cycle] = await q(`
  SELECT id, name, code, status, starts_at, ends_at, loan_interest_rate_pct::numeric AS rate
  FROM exhibition_cycles WHERE status='active' ORDER BY id DESC LIMIT 1`)
if (!cycle) {
  console.log('no active season')
  process.exit(0)
}
console.log(`season #${cycle.id} ${cycle.name || cycle.code} · ${cycle.starts_at} → ${cycle.ends_at} · interest ${cycle.rate}%`)
console.log(`qualifying amount ${money(MIN)}\n`)

// ── 1. What statuses exist, and how many confirmed orders ─────────────
console.log('=== order statuses in this season (exact strings) ===')
for (const r of await q(
  `SELECT '[' || status || ']' AS status, count(*)::int AS n, SUM(total_amount)::numeric AS total
   FROM exhibition_orders WHERE cycle_id=$1 GROUP BY status ORDER BY n DESC`, [cycle.id]
)) console.log(`  ${r.status.padEnd(18)} ${String(r.n).padStart(5)}  ${money(r.total).padStart(16)}`)

// ── 2. Rebuild the ticket list exactly as the route does ──────────────
const rows = await q(`
  WITH confirmed AS (
    SELECT eo.id, eo.member_id, eo.member_name_snapshot, eo.total_amount, eo.payment_option,
           eo.order_id, eo.created_at,
           (SELECT COALESCE(SUM(eol.amount), NULL) FROM exhibition_order_lines eol WHERE eol.order_id = eo.id) AS line_sum,
           (SELECT count(*) FROM exhibition_order_lines eol WHERE eol.order_id = eo.id)::int AS line_count
    FROM exhibition_orders eo
    WHERE eo.cycle_id = $1 AND eo.status = 'Confirmed'
  )
  SELECT upper(btrim(COALESCE(member_id,''))) AS key,
         count(*)::int AS orders,
         COALESCE(SUM(COALESCE(line_sum, total_amount)),0)::numeric AS goods,
         COALESCE(SUM(total_amount),0)::numeric AS billed,
         max(member_name_snapshot) AS snap_name,
         count(*) FILTER (WHERE line_sum IS NULL)::int AS orders_without_lines,
         count(*) FILTER (WHERE line_sum = 0)::int AS orders_zero_lines
  FROM confirmed GROUP BY 1`, [cycle.id])

const blank = rows.filter((r) => !r.key)
const qualifiers = rows.filter((r) => r.key && Number(r.goods) >= MIN)
const allShopping = rows.filter((r) => r.key)
const onBilled = rows.filter((r) => r.key && Number(r.billed) >= MIN)

console.log('\n=== rebuilt ticket list (goods value from order lines) ===')
console.log(`  ${allShopping.length} members with confirmed orders`)
console.log(`  ${qualifiers.length} qualify at ${money(MIN)}`)
console.log(`  ${onBilled.length} would qualify if measured on total_amount (goods + loan interest)`)
console.log(`  ${blank.length} order groups have a blank member_id (${blank.reduce((s, r) => s + r.orders, 0)} orders, ${money(blank.reduce((s, r) => s + Number(r.billed), 0))}) — these are dropped`)

// ── 3. Everyone just under the line, in case the desk expects them ────
const near = allShopping
  .filter((r) => Number(r.goods) < MIN)
  .sort((a, b) => Number(b.goods) - Number(a.goods))
  .slice(0, 10)
console.log('\n=== closest to qualifying, from below ===')
for (const r of near) console.log(`  ${r.key.padEnd(11)} ${String(r.snap_name || '').slice(0, 28).padEnd(29)} ${money(r.goods).padStart(14)}  short ${money(MIN - Number(r.goods))}`)

// ── 4. Exclusion checks ───────────────────────────────────────────────
let problems = 0
const flag = (text) => { problems += 1; console.log(`  ! ${text}`) }

console.log('\n=== exclusion checks ===')

const noLines = await q(`
  SELECT eo.id, eo.order_id, eo.member_id, eo.total_amount::numeric AS total
  FROM exhibition_orders eo
  WHERE eo.cycle_id=$1 AND eo.status='Confirmed'
    AND NOT EXISTS (SELECT 1 FROM exhibition_order_lines eol WHERE eol.order_id = eo.id)
  ORDER BY eo.id`, [cycle.id])
if (noLines.length) {
  flag(`${noLines.length} confirmed orders have no order lines — the route bills them at total_amount (goods + interest)`)
  for (const r of noLines.slice(0, 10)) console.log(`      order ${r.order_id} · ${r.member_id} · ${money(r.total)}`)
} else console.log('  ok  every confirmed order has order lines')

const zeroLines = await q(`
  SELECT eo.id, eo.order_id, eo.member_id, count(eol.*)::int AS lines, SUM(eol.amount)::numeric AS sum
  FROM exhibition_orders eo JOIN exhibition_order_lines eol ON eol.order_id = eo.id
  WHERE eo.cycle_id=$1 AND eo.status='Confirmed'
  GROUP BY eo.id, eo.order_id, eo.member_id HAVING COALESCE(SUM(eol.amount),0) = 0
  ORDER BY eo.id`, [cycle.id])
if (zeroLines.length) {
  flag(`${zeroLines.length} confirmed orders have lines summing to zero — those members count 0 for that order`)
  for (const r of zeroLines.slice(0, 10)) console.log(`      order ${r.order_id} · ${r.member_id} · ${r.lines} lines`)
} else console.log('  ok  no order has lines summing to zero')

const strCase = await q(`
  SELECT member_id, count(*)::int AS n FROM exhibition_orders
  WHERE cycle_id=$1 AND status='Confirmed'
  GROUP BY member_id HAVING member_id <> upper(btrim(member_id)) OR member_id <> btrim(member_id)`, [cycle.id])
if (strCase.length) {
  flag(`${strCase.length} member_id values are stored with stray case or spaces — the page groups on the trimmed uppercase form, so check for a merge`)
  for (const r of strCase.slice(0, 10)) console.log(`      [${r.member_id}] x${r.n}`)
} else console.log('  ok  every member_id is already trimmed uppercase')

const unknown = await q(`
  SELECT DISTINCT eo.member_id FROM exhibition_orders eo
  WHERE eo.cycle_id=$1 AND eo.status='Confirmed'
    AND NOT EXISTS (SELECT 1 FROM members m WHERE upper(btrim(m.member_id)) = upper(btrim(eo.member_id)))`, [cycle.id])
if (unknown.length) {
  flag(`${unknown.length} qualifying-order member_ids have no members row — they appear with no name or phone`)
  for (const r of unknown.slice(0, 10)) console.log(`      ${r.member_id}`)
} else console.log('  ok  every confirmed order belongs to a real member')

// ── 5. Line sum vs stored total, to price the fallback ────────────────
const factor = 1 + Number(cycle.rate) / 100
const drift = await q(`
  SELECT
    count(*) FILTER (WHERE ABS(COALESCE(l.s,0) - eo.total_amount / $2::numeric) <= 1)::int AS exact_goods,
    count(*) FILTER (WHERE ABS(COALESCE(l.s,0) - eo.total_amount) <= 1)::int AS exact_billed,
    count(*)::int AS n
  FROM exhibition_orders eo
  JOIN LATERAL (SELECT SUM(amount) AS s FROM exhibition_order_lines WHERE order_id = eo.id) l ON true
  WHERE eo.cycle_id=$1 AND eo.status='Confirmed'`, [cycle.id, factor])
const d = drift[0]
if (d) {
  console.log(`\n  lines match total_amount/${factor.toFixed(4)} on ${d.exact_goods}/${d.n} orders, total_amount itself on ${d.exact_billed}/${d.n}`)
}

// ── 5b. Who sits right on the line ───────────────────────────────────
// One member either side of the threshold is all it takes for the desk to see
// a different count than the database holds, so print the band around it.
const band = allShopping
  .filter((r) => Math.abs(Number(r.goods) - MIN) <= 60000)
  .sort((a, b) => Number(b.goods) - Number(a.goods))
if (band.length) {
  console.log(`\n=== within ${money(60000)} of the line ===`)
  for (const r of band) {
    console.log(`  ${r.key.padEnd(11)} ${money(r.goods).padStart(14)}  ${Number(r.goods) >= MIN ? 'qualifies' : 'does not'}  (billed ${money(r.billed)})`)
  }
}

// ── 6. Final count, and the top of the list ──────────────────────────
console.log(`\n=== ${qualifiers.length} qualifiers at ${money(MIN)} ===`)
const named = await q(`SELECT member_id, full_name FROM members WHERE upper(btrim(member_id)) = ANY($1::text[])`,
  [qualifiers.map((r) => r.key)])
const nameById = new Map(named.map((m) => [m.member_id, m.full_name]))
const sorted = [...qualifiers].sort((a, b) => Number(b.goods) - Number(a.goods))
for (const r of sorted.slice(0, 10)) {
  console.log(`  ${r.key.padEnd(11)} ${String(nameById.get(r.key) || r.snap_name || '').slice(0, 30).padEnd(31)} ${money(r.goods).padStart(14)}  ${r.orders} order(s)`)
}
if (sorted.length > 10) console.log(`  … and ${sorted.length - 10} more`)

console.log(`\n${problems === 0 ? 'no exclusions found' : `${problems} issue(s) above`} · DONE (read-only)`)
await pool.end()
