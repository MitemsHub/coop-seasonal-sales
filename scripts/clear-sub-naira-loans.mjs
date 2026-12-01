// scripts/clear-sub-naira-loans.mjs
//
// A member carrying a few kobo of interest rounding is not a borrower: the
// eligibility clamp (lib/memberLoanEligibility.js and the atomic SQL functions)
// reads those balances as zero. This clears the stored residue so the clamp is
// a safety net again rather than the only thing keeping those members eligible.
//
// History and update go in ONE transaction: members has no trigger, so the
// member_balance_history rows are the trail and the only record of the old
// values. Counts are asserted before COMMIT — a mismatch rolls everything back.
//
//   node scripts/clear-sub-naira-loans.mjs            # plan only
//   node scripts/clear-sub-naira-loans.mjs --apply    # write it
//
// Needs SUPABASE_DB_URL in .env.local.

import dotenv from 'dotenv'
import pg from 'pg'
dotenv.config({ path: '.env.local' })

const APPLY = process.argv.includes('--apply')
const RESIDUE = 'loans > 0 AND loans < 1'
const SOURCE = 'Loan residue cleanup'
const NOTE = 'Sub-naira interest rounding cleared from members.loans; the eligibility clamp stays as a safety net.'
// A spread of the largest residues plus one with negative sub-naira savings.
const SAMPLE = ['R17921', 'R16717', 'A20036', 'A21100', 'R21355']

const client = new pg.Client({ connectionString: process.env.SUPABASE_DB_URL, ssl: false })
await client.connect()

const plan = async () => {
  const { rows } = await client.query(
    `SELECT count(*)::int AS members, coalesce(sum(loans), 0)::text AS naira FROM members WHERE ${RESIDUE}`,
  )
  return rows[0]
}

// What the database says about a member's room, before and after.
const eligibility = async (memberId) => {
  const { rows } = await client.query(
    `SELECT check_ram_exposure_atomic(
        p_member_id => $1, p_payment_option => 'Savings', p_principal_amount => 0,
        p_cycle_id => NULL, p_qty => 1
     ) AS r`,
    [memberId],
  )
  return rows[0].r
}

const before = await plan()
console.log(`residues: ${before.members} member(s), ₦${before.naira} total`)

const sampleBefore = new Map()
for (const id of SAMPLE) {
  const { rows } = await client.query('SELECT loans::text AS loans FROM members WHERE member_id = $1', [id])
  sampleBefore.set(id, { loans: rows[0]?.loans, eligibility: rows[0] ? await eligibility(id) : null })
}

if (!APPLY) {
  console.log('plan only — re-run with --apply to write.')
  await client.end()
  process.exit(0)
}

if (!before.members) {
  console.log('nothing to clear.')
  await client.end()
  process.exit(0)
}

await client.query('BEGIN')
try {
  const hist = await client.query(
    `INSERT INTO member_balance_history
       (member_id, old_savings, new_savings, old_loans, new_loans, source, changed_by, note)
     SELECT member_id, savings, savings, loans, 0.00, $1, $2, $3
     FROM members WHERE ${RESIDUE}`,
    [SOURCE, 'maintenance script', NOTE],
  )
  const { rowCount } = await client.query(`UPDATE members SET loans = 0 WHERE ${RESIDUE}`)

  // The trail must cover exactly the rows that moved.
  if (hist.rowCount !== before.members || rowCount !== before.members) {
    throw new Error(`expected ${before.members} rows, wrote ${hist.rowCount} history / updated ${rowCount}`)
  }
  await client.query('COMMIT')
  console.log(`cleared ${rowCount} member(s), logged ${hist.rowCount} history row(s)`)
} catch (e) {
  await client.query('ROLLBACK')
  console.error('rolled back:', e.message)
  await client.end()
  process.exit(1)
}

const after = await plan()
const { rows: trail } = await client.query(
  `SELECT count(*)::int AS rows FROM member_balance_history
   WHERE source = $1 AND changed_at >= now() - interval '10 minutes'`,
  [SOURCE],
)
console.log(`\nremaining residues: ${after.members}`)
console.log(`history rows written by this run: ${trail[0].rows}`)

console.log('\nsample — stored balance and database eligibility:')
let changed = 0
for (const id of SAMPLE) {
  const start = sampleBefore.get(id)
  if (!start?.eligibility) continue
  const { rows } = await client.query('SELECT loans::text AS loans FROM members WHERE member_id = $1', [id])
  const now = await eligibility(id)
  const same =
    start.eligibility.savingsEligible === now.savingsEligible &&
    start.eligibility.loanEligible === now.loanEligible &&
    start.eligibility.outstandingLoansTotal === now.outstandingLoansTotal
  if (!same) changed += 1
  console.log(
    `  ${id}  loans ${String(start.loans).padStart(5)} → ${String(rows[0].loans).padStart(5)}  ` +
      `savingsEligible ${start.eligibility.savingsEligible} → ${now.savingsEligible}  ` +
      `loanEligible ${start.eligibility.loanEligible} → ${now.loanEligible}  ${same ? 'unchanged' : 'CHANGED'}`,
  )
}

await client.end()
process.exit(changed ? 1 : 0)
