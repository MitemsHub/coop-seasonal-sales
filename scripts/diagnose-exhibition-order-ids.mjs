// scripts/diagnose-exhibition-order-ids.mjs
// Read-only. Why does an insert into exhibition_orders hit
// "duplicate key value violates unique constraint exhibition_orders_order_id_key"?
// Prints the sequence state, the column default, every order_id in use, and the
// live definitions that mint the value.
import dotenv from 'dotenv'
dotenv.config({ path: '.env.local' })
import pg from 'pg'

const client = new pg.Client({
  connectionString: process.env.SUPABASE_DB_URL,
  ssl: { rejectUnauthorized: false },
})

const q = async (label, sql) => {
  try {
    const { rows } = await client.query(sql)
    return { label, rows }
  } catch (e) {
    return { label, error: e.message }
  }
}

await client.connect()
const results = []

results.push(await q('sequence', "select last_value, is_called from exhibition_order_number_seq"))
results.push(await q('all sequences', "select sequencename, last_value from pg_sequences where schemaname='public' and sequencename ilike '%order%'"))
results.push(await q('column default', "select column_default, is_nullable from information_schema.columns where table_schema='public' and table_name='exhibition_orders' and column_name='order_id'"))
results.push(await q('counts', "select count(*)::int as orders, count(distinct order_id)::int as distinct_ids, max(order_id) as max_text from exhibition_orders"))
results.push(await q('id shapes', "select case when order_id ~ '^EXH[0-9]+$' then 'EXHnnn' when order_id ~ '^[0-9]+$' then 'numeric' else 'other' end as shape, count(*)::int, min(order_id) as min_example, max(order_id) as max_example from exhibition_orders group by 1"))
results.push(await q('highest numeric part', "select order_id, substring(order_id from 4)::bigint as n from exhibition_orders where order_id ~ '^EXH[0-9]+$' order by n desc limit 12"))
results.push(await q('ids at or above the sequence', "select order_id from exhibition_orders where order_id ~ '^EXH[0-9]+$' and substring(order_id from 4)::bigint >= (select last_value from exhibition_order_number_seq) order by 1"))
results.push(await q('next values', "select 'EXH' || lpad((last_value + 1)::text, 3, '0') as next_id, exists (select 1 from exhibition_orders e where e.order_id = 'EXH' || lpad((last_value + 1)::text, 3, '0')) as already_used from exhibition_order_number_seq"))
results.push(await q('gaps', "select count(*)::int as used, (select last_value from exhibition_order_number_seq) - count(*) as burned from exhibition_orders where order_id ~ '^EXH[0-9]+$'"))
results.push(await q('recent orders', "select id, order_id, source, status, created_at from exhibition_orders order by id desc limit 10"))
results.push(await q('constraints', "select conname, pg_get_constraintdef(oid) as def from pg_constraint where conrelid='public.exhibition_orders'::regclass"))
results.push(await q('triggers', "select tgname, pg_get_triggerdef(oid) as def from pg_trigger where tgrelid='public.exhibition_orders'::regclass and not tgisinternal"))
results.push(await q('next_exhibition_order_id', "select pg_get_functiondef('public.next_exhibition_order_id'::regproc) as def"))
results.push(await q(
  'create_exhibition_order_atomic insert',
  "select substring(pg_get_functiondef('public.create_exhibition_order_atomic'::regproc) from '(?i)INSERT INTO exhibition_orders.{0,400}') as def",
))
results.push(await q(
  'other functions touching order_id',
  "select p.proname from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.prosrc ilike '%exhibition_order_number_seq%'",
))

for (const r of results) {
  console.log(`\n== ${r.label}`)
  if (r.error) console.log('  ERROR:', r.error)
  else for (const row of r.rows) console.log('  ', JSON.stringify(row))
}

await client.end()
