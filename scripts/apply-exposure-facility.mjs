// scripts/apply-exposure-facility.mjs
// Applies migrations/zz-exhibition-exposure-facility.sql — the file that must
// sort last, because every definition of the function is a CREATE OR REPLACE.
//
// The function decides every exhibition loan limit, so this script records the
// definition it is replacing and then checks the new arithmetic against the
// member's own figures, independently of the function:
//
//   facility   = min(savings × 5, global limit)              (limit when set)
//   space      = facility − outstanding
//   active     = space > 0 ? space + pool
//                          : max(0, pool − min(season loans, −space))
//   retiree    = max(0, savings − outstanding)
//
// Every published loanSpaceParts must also add back up to loanEligible.
//
//   node scripts/apply-exposure-facility.mjs            # dry run
//   node scripts/apply-exposure-facility.mjs --apply    # write it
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
  `select id, name, exh_no_space_junior, exh_no_space_senior, exh_no_space_executive,
          exh_loan_cap_include_interest
     from exhibition_cycles
    where status = 'active'
    order by created_at desc
    limit 1`
)
const cycle = cycleRows[0]
if (!cycle) throw new Error('No active exhibition cycle — nothing to verify against.')
const cycleId = cycle.id
const capIncludesInterest = cycle.exh_loan_cap_include_interest !== false
const poolByCategory = {
  executive: Number(cycle.exh_no_space_executive || 0),
  senior: Number(cycle.exh_no_space_senior || 0),
  junior: Number(cycle.exh_no_space_junior || 0),
}

// Season borrowing per member, on the same basis the function uses.
const { rows: seasonRows } = await client.query(
  `select eo.member_id,
          sum(case when $2 then eo.total_amount
                   else coalesce((select sum(eol.amount) from exhibition_order_lines eol where eol.order_id = eo.id), eo.total_amount)
              end) as borrowed
     from exhibition_orders eo
    where eo.cycle_id = $1
      and eo.payment_option = 'Loan'
      and eo.status in ('Pending','Approved','Delivered','Confirmed')
    group by eo.member_id`,
  [cycleId, capIncludesInterest]
)
const borrowedBy = new Map(seasonRows.map((r) => [r.member_id, Number(r.borrowed || 0)]))

// Members whose loans/savings put them on each side of the rule, plus the
// member from the screenshot.
const { rows: picks } = await client.query(
  `select m.member_id, m.savings, m.loans, m.global_limit, m.grade, m.category,
          coalesce(g.category, 'Junior') as grade_category
     from members m
     left join grade_limits g on lower(g.grade) = lower(coalesce(m.grade, ''))
    where m.savings > 0
    order by (m.loans + coalesce((select sum(case when $2 then eo.total_amount
                                                   else coalesce((select sum(eol.amount) from exhibition_order_lines eol where eol.order_id = eo.id), eo.total_amount) end)
                                    from exhibition_orders eo
                                   where eo.member_id = m.member_id and eo.cycle_id = $1
                                     and eo.payment_option = 'Loan'
                                     and eo.status in ('Pending','Approved','Delivered','Confirmed')), 0))
             > m.savings * 5 desc,
             m.savings desc
    limit 40`,
  [cycleId, capIncludesInterest]
)
// The member from the Checker screenshot, on the exact rule the fix changes.
const { rows: screenshot } = await client.query(
  `select m.member_id, m.savings, m.loans, m.global_limit, m.grade, m.category,
          coalesce(g.category, 'Junior') as grade_category
     from members m
     left join grade_limits g on lower(g.grade) = lower(coalesce(m.grade, ''))
    where m.member_id = 'A22973'`
)
if (screenshot[0] && !picks.some((p) => p.member_id === 'A22973')) picks.unshift(screenshot[0])

const call = async (memberId) => {
  const { rows } = await client.query(
    `select check_exhibition_exposure_atomic($1, 'Loan', 0, $2) as r`,
    [memberId, cycleId]
  )
  return rows[0].r
}

const before = new Map()
for (const m of picks) before.set(m.member_id, await call(m.member_id))

const backupDir = path.join('scripts', 'exposure-fn-backups')
fs.mkdirSync(backupDir, { recursive: true })
const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const backupPath = path.join(backupDir, `check_exhibition_exposure_atomic_PRE-excess-once-${stamp}.sql`)
fs.writeFileSync(backupPath, await readDef())
console.log('backed up →', backupPath)

if (APPLY) {
  const sql = fs.readFileSync('migrations/zz-exhibition-exposure-facility.sql', 'utf8')
  await client.query(sql)
  console.log('applied migrations/zz-exhibition-exposure-facility.sql')
} else {
  console.log('dry run — pass --apply to write')
}

const groupOf = (cat) => {
  const c = String(cat || '').toLowerCase()
  if (c.startsWith('p') || c.includes('pension')) return 'pensioner'
  if (c.startsWith('r') || c.includes('retire')) return 'retiree'
  return 'active'
}

let bad = 0
let raised = 0
let lowered = 0
for (const m of picks) {
  const after = await call(m.member_id)
  const prev = before.get(m.member_id)
  const group = groupOf(m.category)
  const savings = Number(m.savings || 0)
  const outstanding = Number(after?.outstandingLoansTotal || 0)
  const globalLimit = Number(m.global_limit || 0)
  const facility = globalLimit > 0 ? Math.min(savings * 5, globalLimit) : savings * 5
  const space = facility - outstanding
  const pool = poolByCategory[String(m.grade_category || 'junior').toLowerCase()] ?? 0
  const borrowed = borrowedBy.get(m.member_id) || 0

  let expected = null
  const refused = after?.loanEligible == null
  if (refused) expected = null
  else if (group === 'retiree') expected = Math.max(0, savings - outstanding)
  else if (group === 'active') {
    expected = space > 0
      ? space + pool
      : Math.max(0, pool - Math.min(borrowed, Math.max(0, -space)))
  }

  const parts = Array.isArray(after?.loanSpaceParts) ? after.loanSpaceParts : null
  const partsSum = parts
    ? parts.reduce((sum, p, i) => (i === 0 || p.op !== '-' ? sum + Number(p.amount) : sum - Number(p.amount)), 0)
    : null
  const reconciles = parts ? Math.abs(partsSum - Number(after?.loanEligible || 0)) < 1 : true
  const matches = expected == null || Math.abs(expected - Number(after?.loanEligible || 0)) < 1
  const changed = Math.abs(Number(prev?.loanEligible || 0) - Number(after?.loanEligible || 0)) >= 1
  if (changed) {
    if (Number(after?.loanEligible || 0) > Number(prev?.loanEligible || 0)) raised++
    else lowered++
  }
  if (!reconciles || !matches) bad++
  console.log(
    [
      m.member_id.padEnd(8),
      group.padEnd(9),
      `was ${Number(prev?.loanEligible || 0).toLocaleString()}`.padEnd(22),
      `now ${Number(after?.loanEligible || 0).toLocaleString()}`.padEnd(22),
      parts ? `parts ${parts.map((p) => `${p.op === '-' ? '− ' : p.op === '+' ? '+ ' : ''}${p.label} ${Number(p.amount).toLocaleString()}`).join(' ')}` : 'parts (not published)',
      reconciles ? 'reconciles' : 'PARTS MISMATCH',
      refused ? 'NO FIGURES (refused)' : matches ? 'as expected' : `EXPECTED ${expected.toLocaleString()}`,
    ].join('  ')
  )
}

console.log(`\n${raised} member(s) gained room, ${lowered} changed downwards`)
console.log(bad ? `FAILED: ${bad} member(s) disagree` : 'OK: every figure matches the independent arithmetic and every published note reconciles')
await client.end()
if (bad) process.exitCode = 1
