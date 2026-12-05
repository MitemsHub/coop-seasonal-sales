// scripts/audit-retiree-loan-vs-savings.mjs — READ-ONLY.
// The desk question: for retirees who applied in the exhibition, is the loan
// they shopped with more than their savings?
//
// exhibition_orders stores the repayable total (goods + interest) in
// total_amount; the goods principal is total / (1 + rate). The retiree rule
// ("never more than savings") is measured on that principal, which is exactly
// what the live limit function reports as loanExposure.
import pg from 'pg'
import dotenv from 'dotenv'
dotenv.config({ path: '.env.local' })
const pool = new pg.Pool({
  connectionString: process.env.SUPABASE_DB_URL,
  ssl: /(localhost|127\.0\.0\.1)/.test(process.env.SUPABASE_DB_URL || '') ? false : { rejectUnauthorized: false },
  max: 2, connectionTimeoutMillis: 20000, statement_timeout: 45000,
})
const q = async (sql, params = []) => (await pool.query(sql, params)).rows
const money = (n) => '₦' + Number(n || 0).toLocaleString('en-NG', { maximumFractionDigits: 2 })

const [{ rate }] = await q(`SELECT loan_interest_rate_pct::numeric AS rate FROM exhibition_cycles WHERE status='active' LIMIT 1`)
const factor = 1 + Number(rate) / 100
console.log(`active season interest ${rate}% → loan principal = stored total / ${factor.toFixed(4)}\n`)

const RETIREE = `(LEFT(LOWER(COALESCE(m.category,'')),1)='r' OR LOWER(COALESCE(m.category,'')) LIKE '%retire%')`
const LIVE = `('Pending','Approved','Delivered','Confirmed')`

const rows = await q(`
  SELECT m.member_id, m.full_name, COALESCE(m.savings,0)::numeric AS savings,
         COALESCE(m.loans,0)::numeric AS other_loans,
         count(*) FILTER (WHERE eo.payment_option='Loan' AND eo.status IN ${LIVE})::int AS loan_orders,
         COALESCE(SUM(eo.total_amount) FILTER (WHERE eo.payment_option='Loan' AND eo.status IN ${LIVE}),0)::numeric AS loan_total,
         COALESCE(SUM(eo.total_amount) FILTER (WHERE eo.payment_option='Savings' AND eo.status IN ${LIVE}),0)::numeric AS savings_total
  FROM members m JOIN exhibition_orders eo ON eo.member_id = m.member_id
  WHERE ${RETIREE} AND eo.cycle_id = (SELECT id FROM exhibition_cycles WHERE status='active' LIMIT 1)
  GROUP BY m.member_id, m.full_name, m.savings, m.loans
  ORDER BY m.member_id`)

let fails = 0
console.log('member      name                            savings        loan principal   other loans     headroom     verdict')
console.log('-'.repeat(130))
for (const r of rows) {
  const principal = Math.round(Number(r.loan_total) / factor)
  const headroom = Number(r.savings) - principal - Number(r.other_loans)
  const over = principal > Number(r.savings)
  const combinedOver = headroom < 0
  if (over || combinedOver) fails++
  const verdict = over
    ? 'LOAN ABOVE SAVINGS'
    : combinedOver
      ? 'savings eaten by other loans'
      : 'within savings'
  console.log(
    `${r.member_id.padEnd(11)} ${String(r.full_name).slice(0, 30).padEnd(31)} ${money(r.savings).padStart(13)} ${money(principal).padStart(16)} ${money(r.other_loans).padStart(14)} ${money(headroom).padStart(13)}  ${verdict}`
  )
}
console.log(`\n${rows.length} retirees applied · ${fails} flagged`)

// Confirm with the live function itself: what room does each retiree have now?
console.log('\n=== live loan room per retiree (check_exhibition_exposure_atomic) ===')
for (const r of rows) {
  try {
    const res = (await q(`SELECT check_exhibition_exposure_atomic($1,'Loan',0,(SELECT id FROM exhibition_cycles WHERE status='active' LIMIT 1)) AS res`, [r.member_id]))[0].res
    const elig = res?.loanEligible ?? res?.eligibility?.loanEligible
    console.log(`  ${r.member_id} group=${res?.memberGroup ?? '?'} loanEligible=${money(elig)} exposure=${money(res?.loanExposure)}`)
  } catch (e) {
    console.log(`  ${r.member_id} check failed: ${e.message}`)
  }
}

await pool.end()
console.log('\nDONE (read-only)')
