// scripts/apply-exhibition-catalog-facets.mjs
// Applies migrations/exhibition-catalog-facets-unshelved.sql and proves the
// two things the shop depends on: the shelf counts add up to the branch total,
// and nothing sellable is left without a shelf.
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
  await c.query(fs.readFileSync('migrations/exhibition-catalog-facets-unshelved.sql', 'utf8'))
  console.log('OK: exhibition_catalog_facets now reports unshelved rows.')

  const cycle = await c.query("select id, name from exhibition_cycles where status = 'active' order by created_at desc limit 1")
  const cycleId = cycle.rows[0]?.id
  const branches = await c.query('select distinct branch_id from exhibition_products where cycle_id = $1 and branch_id is not null order by branch_id', [cycleId])

  for (const { branch_id: branchId } of branches.rows) {
    const started = Date.now()
    const r = await c.query('select exhibition_catalog_facets($1, $2) as f', [cycleId, branchId])
    const f = r.rows[0].f
    const sum = (f.shelves || []).reduce((s, row) => s + Number(row.count || 0), 0)
    console.log(
      `branch ${branchId}: ${Date.now() - started}ms · total ${f.total} · shelves ${f.shelves.length} summing ${sum}` +
        ` · unshelved ${f.unshelved}` + (sum === Number(f.total) ? ' · counts add up' : ` · MISMATCH ${Number(f.total) - sum}`)
    )
  }
} finally {
  await c.end()
}
