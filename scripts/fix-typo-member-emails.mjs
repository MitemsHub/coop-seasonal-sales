// scripts/fix-typo-member-emails.mjs
// One-off data fix: correct member email addresses whose DOMAIN is a misspelling
// of a real provider, so reset/sign-in codes stop going to a mailbox that cannot
// exist. Only unambiguous typos are mapped; anything doubtful is listed and left
// alone for a human to decide.
//
//   node scripts/fix-typo-member-emails.mjs           # dry run (default)
//   node scripts/fix-typo-member-emails.mjs --apply   # write the corrections
import dotenv from 'dotenv'
dotenv.config({ path: '.env.local' })
import pg from 'pg'

const MAP = {
  'gamil.com': 'gmail.com',
  'yahool.com': 'yahoo.com',
  'yhaoo.com': 'yahoo.com',
  'gmail.com.': 'gmail.com',
}

// Not auto-corrected: 'nai.com' and 'gmail.org' could be real inboxes or
// typos of naij.com / gmail.com; guessing wrong locks a member out.
const REVIEW = ['nai.com', 'gmail.org', 'cenbank.org', 'cbn.org.ng', 'naija.com']

const APPLY = process.argv.includes('--apply')
const db = new pg.Client({ connectionString: process.env.SUPABASE_DB_URL, ssl: { rejectUnauthorized: false } })
await db.connect()

const { rows } = await db.query(
  `select member_id, email, auth_user_id from members
   where lower(split_part(btrim(email), '@', 2)) = any($1::text[])
   order by member_id`,
  [Object.keys(MAP)],
)

const fixes = []
for (const r of rows) {
  const raw = String(r.email).trim()
  const at = raw.lastIndexOf('@')
  const local = raw.slice(0, at)
  const domain = raw.slice(at + 1).toLowerCase()
  const target = MAP[domain]
  if (!target) continue
  const fixed = `${local}@${target}`
  const clash = await db.query(`select member_id from members where lower(btrim(email)) = lower($1) and member_id <> $2`, [fixed, r.member_id])
  fixes.push({ ...r, raw, fixed, clash: clash.rows.map((c) => c.member_id) })
}

console.log(APPLY ? 'APPLYING' : 'DRY RUN (pass --apply to write)')
for (const f of fixes) {
  console.log(`${f.member_id}  ${f.raw}  ->  ${f.fixed}${f.clash.length ? `  !! already used by ${f.clash.join(', ')}` : ''}`)
}

const safe = fixes.filter((f) => f.clash.length === 0)
if (APPLY) {
  for (const f of safe) {
    await db.query(`update members set email = $1 where member_id = $2`, [f.fixed, f.member_id])
  }
  console.log(`\nupdated ${safe.length} member row(s)${fixes.length - safe.length ? `; skipped ${fixes.length - safe.length} on a duplicate address` : ''}`)
} else {
  console.log(`\n${safe.length} safe correction(s), ${fixes.length - safe.length} blocked by a duplicate address`)
}

const linked = fixes.filter((f) => f.auth_user_id)
console.log(`with a linked auth account (needs the same fix in Supabase Auth): ${linked.length}`)

const review = await db.query(
  `select lower(split_part(btrim(email), '@', 2)) domain, count(*)::int n
   from members where lower(split_part(btrim(email), '@', 2)) = any($1::text[])
   group by 1 order by 2 desc`,
  [REVIEW],
)
console.log('left for review:', review.rows.map((r) => `${r.domain} ${r.n}`).join(', ') || 'none')
await db.end()
