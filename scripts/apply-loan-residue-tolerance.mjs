// scripts/apply-loan-residue-tolerance.mjs
// Applies migrations/zzz-loan-residue-tolerance.sql — the last definition of
// check_exhibition_exposure_atomic, which stops a sub-naira loan residue from
// zeroing a member's savings allowance.
//
// Backs up the definition it replaces, then checks the fix against the rule
// itself, independently of the function:
//
//   residue  (< ₦1)      savings room = max(0, ½ savings − savings exposure)
//   real loan (≥ ₦1)     savings room = 0, every screen and refusal unchanged
//
//   node scripts/apply-loan-residue-tolerance.mjs           # dry run
//   node scripts/apply-loan-residue-tolerance.mjs --apply   # write it
import dotenv from 'dotenv'
dotenv.config({ path: '.env.local' })
import pg from 'pg'
import fs from 'node:fs'
import path from 'node:path'

const APPLY = process.argv.includes('--apply')
const client = new pg.Client({ connectionString: process.env.SUPABASE_DB_URL, ssl: false })
await client.connect()

const readDef = async () => {
  const { rows } = await client.query(
    `select pg_get_functiondef(p.oid) as def
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where p.proname = 'check_exhibition_exposure_atomic' and n.nspname = 'public'`
  )
  return rows[0]?.def || ''
}

const { rows: cycleRows } = await client.query(
  `select id from exhibition_cycles where status = 'active' order by created_at desc limit 1`
)
if (!cycleRows[0]) throw new Error('No active exhibition cycle — nothing to verify against.')
const cycleId = cycleRows[0].id

// Everyone the rule touches: the screenshot member, the largest sub-naira
// residues, and a spread of members with real loans to prove they did not move.
const { rows: picks } = await client.query(
  `(select member_id from members where member_id = 'A19110')
   union all
   (select member_id from members where loans > 0 and loans < 1 order by loans desc limit 12)
   union all
   (select member_id from members where loans >= 1 and savings > 0 order by loans asc limit 6)`
)

const call = async (memberId, option = 'Savings') => {
  const { rows } = await client.query(
    `select check_exhibition_exposure_atomic($1, $2, 0, $3) as r`,
    [memberId, option, cycleId]
  )
  return rows[0].r
}

const snap = async (memberId) => {
  const savings = await call(memberId, 'Savings')
  const loan = await call(memberId, 'Loan')
  return { savings, loan }
}

const before = new Map()
for (const { member_id: id } of picks) before.set(id, await snap(id))

const backupDir = path.join('scripts', 'exposure-fn-backups')
fs.mkdirSync(backupDir, { recursive: true })
const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const backupPath = path.join(backupDir, `check_exhibition_exposure_atomic_PRE-loan-residue-${stamp}.sql`)
fs.writeFileSync(backupPath, await readDef())
console.log('backed up →', backupPath)

if (APPLY) {
  await client.query(fs.readFileSync('migrations/zzz-loan-residue-tolerance.sql', 'utf8'))
  console.log('applied migrations/zzz-loan-residue-tolerance.sql')
} else {
  console.log('dry run — pass --apply to write')
}

// The rule as the function states it, worked out from the member row and the
// orders themselves — savings exposure is this season's exhibition orders paid
// from savings plus the Savings-paid food delivered in the same year (and not
// already rolled into the loan file).
const expectedSavings = async (memberId) => {
  const { rows } = await client.query(
    `select m.savings,
            m.loans,
            coalesce((
              select sum(eo.total_amount) from exhibition_orders eo
               where eo.member_id = m.member_id and eo.cycle_id = $2
                 and eo.payment_option = 'Savings'
                 and eo.status in ('Pending','Approved','Delivered','Confirmed')
            ), 0)
            + coalesce((
              select sum(o.total_amount) from orders o
               where o.member_id = m.member_id
                 and o.payment_option::text = 'Savings'
                 and o.status in ('Pending','Posted','Delivered')
                 and coalesce((
                       select coalesce(nullif(substring(fc.name from '(?:19|20)[0-9]{2}'), '')::int,
                                       extract(year from fc.created_at)::int)
                         from cycles fc where fc.id = o.cycle_id
                     ), extract(year from o.created_at)::int)
                     = coalesce((
                         select extract(year from ec.starts_at)::int
                           from exhibition_cycles ec where ec.id = $2
                       ), extract(year from now())::int)
            ), 0) as savings_exposure
       from members m where m.member_id = $1`,
    [memberId, cycleId]
  )
  const r = rows[0]
  const loans = Number(r.loans || 0)
  const savings = Number(r.savings || 0)
  const exposure = Number(r.savings_exposure || 0)
  return loans < 1 ? Math.max(0, savings * 0.5 - exposure) : 0
}

let bad = 0
let freed = 0
for (const { member_id: id } of picks) {
  const prev = before.get(id)
  const now = await snap(id)
  const want = await expectedSavings(id)
  const got = Number(now.savings?.savingsEligible || 0)
  const partsSum = Array.isArray(now.loan?.loanSpaceParts)
    ? now.loan.loanSpaceParts.reduce(
        (sum, p, i) => (i === 0 || p.op !== '-' ? sum + Number(p.amount) : sum - Number(p.amount)),
        0
      )
    : null
  const reconciles = partsSum == null || Math.abs(partsSum - Number(now.loan?.loanEligible || 0)) < 1
  const matches = Math.abs(want - got) < 1 && reconciles
  const wasOff = Number(prev.savings?.savingsEligible || 0) < 1 && got >= 1
  if (wasOff) freed++
  if (!matches) bad++
  console.log(
    [
      id.padEnd(8),
      `savings was ${Number(prev.savings?.savingsEligible || 0).toLocaleString()}`.padEnd(28),
      `now ${got.toLocaleString()}`.padEnd(20),
      `expected ${want.toLocaleString()}`.padEnd(22),
      reconciles ? 'parts reconcile' : 'PARTS MISMATCH',
      matches ? 'ok' : 'MISMATCH',
    ].join('  ')
  )
}

// The member from the screenshot, at a cart that fits and one that does not.
const limit = Number((await call('A19110')).savingsEligible || 0)
const fits = await client.query(`select check_exhibition_exposure_atomic('A19110','Savings', $1, $2) as r`, [
  Math.floor(limit),
  cycleId,
])
const over = await client.query(`select check_exhibition_exposure_atomic('A19110','Savings', $1, $2) as r`, [
  Math.ceil(limit) + 1000,
  cycleId,
])
console.log(
  `\nA19110 cart at the limit: ${fits.rows[0].r.ok ? 'allowed' : `refused — ${fits.rows[0].r.error}`}`
)
console.log(
  `A19110 cart 1,000 over: ${over.rows[0].r.ok ? 'ALLOWED (should not be)' : `refused — ${over.rows[0].r.error}`}`
)

console.log(`\n${freed} member(s) gained a savings allowance`)
console.log(bad ? `FAILED: ${bad} member(s) disagree` : 'OK: savings room matches the rule and loan notes still reconcile')
await client.end()
if (bad || over.rows[0].r.ok) process.exitCode = 1
