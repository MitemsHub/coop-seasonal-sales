// scripts/apply-exhibition-shop-shell-global.mjs
// Applies migrations/add-exhibition-shop-shell-global.sql and times the
// member-independent shell, so its cost is known before the route depends on
// it.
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
  await c.query(fs.readFileSync('migrations/add-exhibition-shop-shell-global.sql', 'utf8'))
  console.log('OK: exhibition_shop_shell() is in place.')

  for (const run of [1, 2, 3]) {
    const started = Date.now()
    const r = await c.query('select exhibition_shop_shell() as shell')
    const shell = r.rows[0].shell
    console.log(
      `run ${run}: ${Date.now() - started}ms · cycle ${shell.cycle?.name || '—'} · branches ${shell.branches.length} · ` +
        `stands ${shell.vendors.length} · categories ${shell.categories.length} · ${JSON.stringify(shell).length}B`
    )
  }
} finally {
  await c.end()
}
