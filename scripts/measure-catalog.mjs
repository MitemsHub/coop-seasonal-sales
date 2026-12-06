// scripts/measure-catalog.mjs
// Times the deployed member catalogue the way a shopper's first request
// arrives: fresh TLS connection, no browser cache, a real member cookie.
//
//   node scripts/measure-catalog.mjs --seq 3 --burst 8
//
// --burst fires N requests at once, which makes Vercel scale out and puts the
// new requests on instances that were not serving before — the cold path.
// Prints TTFB (what the member waits for) next to the route's own
// Server-Timing stages, so a regression can be attributed instead of guessed.
import fs from 'node:fs'
import https from 'node:https'
import crypto from 'node:crypto'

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

const args = process.argv.slice(2)
const argOf = (name, fallback) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? Number(args[i + 1]) : fallback
}
const SEQ = argOf('seq', 3)
const BURST = argOf('burst', 8)
const KEEP_ALIVE = args.includes('--keepalive')
const BASE = process.env.MEASURE_BASE || 'https://sales.cbncoopng.com'
const MEMBER = process.env.MEASURE_MEMBER || 'A27542'

const { sign } = await import('../lib/signingEdge.js')

// The member's own branch, so the token is shaped exactly like the app's.
const pg = (await import('pg')).default
const db = new pg.Client({ connectionString: process.env.SUPABASE_DB_URL, ssl: { rejectUnauthorized: false } })
await db.connect()
const { rows } = await db.query(
  'select m.member_id, m.full_name, m.branch_id, b.code as branch_code from members m left join branches b on b.id = m.branch_id where m.member_id = $1',
  [MEMBER]
)
await db.end()
if (!rows.length) throw new Error(`member ${MEMBER} not found`)
const member = rows[0]

const token = await sign(
  { role: 'member', member_id: member.member_id, branch_id: member.branch_id, branch_code: member.branch_code, name: member.full_name },
  900
)

const keepAliveAgent = new https.Agent({ keepAlive: true, maxSockets: 2 })

function request(cb) {
  const url = new URL(`${BASE}/api/exhibition/catalog`)
  url.searchParams.set('limit', '24')
  url.searchParams.set('member_id', MEMBER)
  url.searchParams.set('cb', crypto.randomUUID())
  const started = process.hrtime.bigint()
  const at = () => Number(process.hrtime.bigint() - started) / 1e6
  const t = { connect: null, ttfb: null, total: null }

  // keepAlive off by default: every run is a first request from a new
  // connection, the member's real cold page load. --keepalive reuses one
  // socket, which is what a visitor's second request sees (and keeps a slow
  // local TLS handshake out of the TTFB).
  const req = https.request(
    url,
    {
      method: 'GET',
      agent: KEEP_ALIVE ? keepAliveAgent : new https.Agent({ keepAlive: false }),
      headers: { cookie: `member_token=${token}`, accept: 'application/json', 'user-agent': 'coop-measure/1' },
    },
    (res) => {
      t.ttfb = at()
      let bytes = 0
      res.on('error', (e) => cb({ ...t, status: res.statusCode, error: e.message }))
      res.on('data', (chunk) => {
        bytes += chunk.length
      })
      res.on('end', () => {
        t.total = at()
        cb({
          ...t,
          status: res.statusCode,
          bytes,
          timing: res.headers['server-timing'] || '',
          vercelId: res.headers['x-vercel-id'] || '',
          cache: res.headers['x-vercel-cache'] || '',
        })
      })
    }
  )
  req.on('socket', (socket) => {
    socket.once('secureConnect', () => {
      t.connect = at()
    })
  })
  req.on('error', (e) => cb({ ...t, error: e.message }))
  req.end()
}

const all = []
function report(label, r) {
  all.push({ label, ...r })
  const ms = (v) => (v == null ? '   —' : `${v.toFixed(0).padStart(4)}`)
  console.log(
    `${label.padEnd(7)} status=${r.status ?? 'ERR'} connect=${ms(r.connect)} ttfb=${ms(r.ttfb)} total=${ms(r.total)} ` +
      `${String(r.bytes ?? 0).padStart(6)}B  ${r.timing}${r.error ? `  ERROR ${r.error}` : ''}`
  )
}

console.log(`member ${member.member_id} · branch ${member.branch_id}/${member.branch_code} · ${BASE}`)
for (let i = 1; i <= SEQ; i++) {
  await new Promise((resolve) => request((r) => (report(`seq${i}`, r), resolve())))
}

if (BURST > 0) {
  console.log(`\nburst of ${BURST} at once (forces new instances):`)
  await Promise.all(
    Array.from({ length: BURST }, (_, i) => new Promise((resolve) => request((r) => (report(`burst${i + 1}`, r), resolve()))))
  )
}

const ok = all.filter((r) => r.status === 200 && r.ttfb != null).sort((a, b) => a.ttfb - b.ttfb)
if (ok.length) {
  const pick = (p) => ok[Math.min(ok.length - 1, Math.floor(ok.length * p))].ttfb.toFixed(0)
  console.log(`\n200s: ${ok.length}/${all.length} · ttfb min ${ok[0].ttfb.toFixed(0)}ms · p50 ${pick(0.5)}ms · max ${ok[ok.length - 1].ttfb.toFixed(0)}ms`)
  const statuses = [...new Set(all.map((r) => r.status ?? 'ERR'))]
  console.log(`statuses: ${statuses.join(', ')}`)
}
