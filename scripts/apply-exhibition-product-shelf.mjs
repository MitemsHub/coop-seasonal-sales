// scripts/apply-exhibition-product-shelf.mjs
// Applies migrations/add-exhibition-product-shelf.sql to the database in
// SUPABASE_DB_URL and reports what the catalogue can now page on.
//
// DDL only — no product data is touched. shelf_key is filled afterwards by
// POST /api/admin/exhibition/products/shelves, which runs the same shelf logic
// the shop uses.
//
// Env: SUPABASE_DB_URL (loaded from .env.local / .env.local.remote / .env).
import fs from 'node:fs'

function loadEnv() {
  const out = {}
  for (const f of ['.env.local', '.env.local.remote', '.env']) {
    try {
      for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
        const m = line.match(/^([A-Z0-9_]+)=(.*)$/)
        if (m && !(m[1] in out)) out[m[1]] = m[2].replace(/^["']|["']$/g, '')
      }
    } catch {}
  }
  for (const [k, v] of Object.entries(out)) if (!(k in process.env)) process.env[k] = v
}
loadEnv()

if (!process.env.SUPABASE_DB_URL) {
  console.error('SUPABASE_DB_URL not set (check .env.local / .env).')
  process.exit(1)
}

const pg = (await import('pg')).default
const c = new pg.Client({ connectionString: process.env.SUPABASE_DB_URL, ssl: { rejectUnauthorized: false } })
await c.connect()

try {
  const sql = fs.readFileSync('migrations/add-exhibition-product-shelf.sql', 'utf8')
  await c.query(sql)
  console.log('OK: shelf_key, price_eff, browse indexes and exhibition_catalog_facets are in place.')

  const cols = await c.query(`
    select column_name, data_type, is_generated
      from information_schema.columns
     where table_schema = 'public' and table_name = 'exhibition_products'
       and column_name in ('shelf_key', 'price_eff')
     order by column_name`)
  for (const r of cols.rows) console.log(`  ${r.column_name}: ${r.data_type}${r.is_generated === 'ALWAYS' ? ' (generated)' : ''}`)

  const fill = await c.query(`
    select count(*)::int as total,
           count(*) filter (where shelf_key is not null)::int as with_shelf,
           count(*) filter (where price_eff is not null)::int as with_price
      from public.exhibition_products
     where cycle_id = 1 and status = 'active' and approval_status = 'approved'`)
  console.log('  products:', fill.rows[0])
  if (fill.rows[0].with_shelf === 0) {
    console.log('  shelf_key is empty — no manual step: the next shop request repairs the stands on its own.')
  }
} finally {
  await c.end()
}
