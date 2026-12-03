// scripts/apply-fix-exhibition-order-number-width.mjs
// Applies migrations/fix-exhibition-order-number-width.sql to the live project.
// Dry-run by default; pass --apply to execute. Prints the sequence state, the
// column default and the next numbers before and after.
import dotenv from 'dotenv'
dotenv.config({ path: '.env.local' })
import fs from 'node:fs'
import pg from 'pg'

const APPLY = process.argv.includes('--apply')
const SQL_PATH = 'migrations/fix-exhibition-order-number-width.sql'
const sql = fs.readFileSync(SQL_PATH, 'utf8')

const client = new pg.Client({ connectionString: process.env.SUPABASE_DB_URL, ssl: { rejectUnauthorized: false } })
await client.connect()

const state = async (label) => {
  const seq = await client.query('select last_value, is_called from exhibition_order_number_seq')
  const def = await client.query(
    "select column_default from information_schema.columns where table_schema='public' and table_name='exhibition_orders' and column_name='order_id'",
  )
  const max = await client.query(
    "select coalesce(max(substring(order_id from 4)::bigint), 0) as max_n from exhibition_orders where order_id ~ '^EXH[0-9]+$'",
  )
  const truncated = await client.query(
    "select id, order_id, created_at from exhibition_orders where order_id ~ '^EXH[0-9]{1,3}$' and created_at > now() - interval '1 day' order by id desc limit 10",
  )
  console.log(`\n${label}`)
  console.log('  sequence:', JSON.stringify(seq.rows[0]))
  console.log('  highest number in use:', max.rows[0].max_n)
  console.log('  default:', def.rows[0]?.column_default)
  if (truncated.rows.length) {
    console.log('  ids minted in the last day with 1-3 digits (check these look right):')
    for (const r of truncated.rows) console.log('   ', r.order_id, `(id ${r.id}, ${r.created_at.toISOString()})`)
  }
}

await state('before')

if (!APPLY) {
  console.log('\nDRY RUN — nothing applied. Re-run with --apply to write.')
  await client.end()
  process.exit(0)
}

await client.query('begin')
try {
  await client.query(sql)
  await client.query('commit')
  console.log('\napplied', SQL_PATH)
} catch (e) {
  await client.query('rollback')
  console.error('\nrolled back:', e.message)
  await client.end()
  process.exit(1)
}

await state('after')

// The allocator must now widen instead of truncating: 1075 -> EXH1075.
const minted = await client.query("select public.next_exhibition_order_id() as id1, public.next_exhibition_order_id() as id2")
console.log('  allocator now returns:', JSON.stringify(minted.rows[0]))
const ok =
  /^EXH\d{4,}$/.test(minted.rows[0].id1) &&
  /^EXH\d{4,}$/.test(minted.rows[0].id2) &&
  minted.rows[0].id1 !== minted.rows[0].id2
console.log(ok ? '\nnext numbers are four digits and unique.' : '\nthe allocator still looks wrong — inspect before relying on it.')

await client.end()
process.exit(ok ? 0 : 1)
