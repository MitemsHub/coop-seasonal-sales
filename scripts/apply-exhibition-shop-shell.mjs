// scripts/apply-exhibition-shop-shell.mjs
// Applies migrations/add-exhibition-shop-shell.sql and times the function for a
// real member, so its cost is known before the route depends on it.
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
  await c.query(fs.readFileSync('migrations/add-exhibition-shop-shell.sql', 'utf8'))
  console.log('OK: exhibition_shop_shell is in place.')

  for (const run of [1, 2, 3]) {
    const started = Date.now()
    const r = await c.query('select exhibition_shop_shell($1) as shell', ['A27542'])
    const shell = r.rows[0].shell
    console.log(
      `run ${run}: ${Date.now() - started}ms · cycle ${shell.cycle?.name || '—'} · branches ${shell.branches.length} · ` +
        `stands ${shell.vendors.length} · categories ${shell.categories.length} · ${JSON.stringify(shell).length}B`
    )
    if (run === 1) console.log('branches:', JSON.stringify(shell.branches))
  }
} finally {
  await c.end()
}
