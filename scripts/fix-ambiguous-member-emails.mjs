// scripts/fix-ambiguous-member-emails.mjs
// One-off data fix: correct the member email DOMAINS that scripts/fix-typo-member-emails.mjs
// left for human review. Mapping confirmed by the co-op:
//   naija.com   -> naij.com     (naij.com is the domain the member base is on)
//   nai.com     -> naij.com
//   gmail.org   -> gmail.com
//   cenbank.org -> cbn.gov.ng   (cbn.gov.ng is the address staff actually use)
//   cbn.org.ng  -> cbn.gov.ng
// Applied on 2026-12-03: 55 rows corrected (49+1 -> naij.com, 1 -> gmail.com,
// 2+2 -> cbn.gov.ng), no row skipped, none of them linked to an auth account.
//
// One bulk UPDATE per domain: a row is skipped when the corrected address is
// already on another member row, so an address is never duplicated.
//
//   node scripts/fix-ambiguous-member-emails.mjs           # dry run (default)
//   node scripts/fix-ambiguous-member-emails.mjs --apply   # write
import dotenv from 'dotenv'
dotenv.config({ path: '.env.local' })
import pg from 'pg'

const MAP = {
  'naija.com': 'naij.com',
  'nai.com': 'naij.com',
  'gmail.org': 'gmail.com',
  'cenbank.org': 'cbn.gov.ng',
  'cbn.org.ng': 'cbn.gov.ng',
}

const APPLY = process.argv.includes('--apply')
const db = new pg.Client({ connectionString: process.env.SUPABASE_DB_URL, ssl: { rejectUnauthorized: false } })
await db.connect()

const SQL = `
  with target as (
    select member_id,
           split_part(btrim(email), '@', 1) || '@' || $2 as new_email,
           email as old_email
    from members
    where lower(split_part(btrim(email), '@', 2)) = $1
  )
  update members m
  set email = t.new_email,
      updated_at = now()
  from target t
  where m.member_id = t.member_id
    and not exists (
      select 1 from members x
      where lower(btrim(x.email)) = lower(t.new_email)
        and x.member_id <> m.member_id
    )
  returning m.member_id, t.old_email, m.email`

console.log(APPLY ? 'APPLYING' : 'DRY RUN (pass --apply to write)')
for (const [from, to] of Object.entries(MAP)) {
  if (APPLY) {
    const { rows } = await db.query(SQL, [from, to])
    console.log(`${from} -> ${to}: updated ${rows.length}`)
    for (const r of rows) console.log(`  ${r.member_id}\t${r.old_email} -> ${r.email}`)
  } else {
    const { rows } = await db.query(
      `select member_id, email from members
       where lower(split_part(btrim(email), '@', 2)) = $1 order by member_id`,
      [from],
    )
    console.log(`${from} -> ${to}: ${rows.length} row(s)`)
    for (const r of rows) console.log(`  ${r.member_id}\t${r.email}`)
  }
}

const left = await db.query(
  `select lower(split_part(btrim(email), '@', 2)) domain, count(*)::int n
   from members where lower(split_part(btrim(email), '@', 2)) = any($1::text[])
   group by 1 order by 2 desc`,
  [Object.keys(MAP)],
)
console.log('\nstill on a wrong domain:', left.rows.length ? left.rows.map((r) => `${r.domain} ${r.n}`).join(', ') : 'none')

await db.end()
