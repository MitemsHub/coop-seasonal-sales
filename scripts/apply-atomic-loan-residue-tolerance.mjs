// scripts/apply-atomic-loan-residue-tolerance.mjs
// Applies migrations/zzz-atomic-order-loan-residue-tolerance.sql — the sub-₦1
// loan-residue clamp for create_food_order_atomic and
// check_ram_exposure_atomic (see the migration header for why the patch is
// applied to the live definition rather than to a pasted copy).
//
//   node scripts/apply-atomic-loan-residue-tolerance.mjs           # dry run
//   node scripts/apply-atomic-loan-residue-tolerance.mjs --apply   # write it
//
// The dry run prints each function's current shape and the exact lines the
// migration would insert. Definitions are backed up before --apply touches
// anything.

import fs from 'node:fs'
import path from 'node:path'
import dotenv from 'dotenv'
import pg from 'pg'

dotenv.config({ path: '.env.local' })

const APPLY = process.argv.includes('--apply')
const FUNCTIONS = ['create_food_order_atomic', 'check_ram_exposure_atomic']
const OLD = 'v_outstanding := v_member_loans + v_loan_exposure;'
const ADDED = [
  '  -- A residue under one naira is interest rounding, not a loan: it reads',
  '  -- ₦0 on every screen. Same clamp as zzz-loan-residue-tolerance.sql and',
  '  -- lib/memberLoanEligibility.js.',
  '  IF v_outstanding < 1 THEN',
  '    v_outstanding := 0;',
  '  END IF;',
]

const client = new pg.Client({ connectionString: process.env.SUPABASE_DB_URL, ssl: false })
await client.connect()

async function load() {
  const { rows } = await client.query(
    `SELECT p.oid,
            p.proname,
            pg_get_function_identity_arguments(p.oid) AS args,
            pg_get_functiondef(p.oid) AS def
     FROM pg_proc p
     JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.proname = ANY($1)
     ORDER BY p.proname, p.oid`,
    [FUNCTIONS],
  )
  return rows
}

const rows = await load()
if (!rows.length) {
  console.error('neither atomic function exists in public')
  process.exit(1)
}

let pending = 0
for (const r of rows) {
  const label = `${r.proname}(${r.args})`
  if (r.def.includes('IF v_outstanding < 1')) {
    console.log(`ok      ${label} — already residue-tolerant`)
    continue
  }
  const hits = r.def.split(OLD).length - 1
  if (hits !== 1) {
    console.error(`FAIL    ${label} — expected 1 outstanding line, found ${hits}`)
    process.exit(1)
  }
  pending += 1
  console.log(`patch   ${label}`)
  for (const line of ADDED) console.log(`          + ${line}`)
}

if (!pending) {
  console.log('\nnothing to do.')
  await client.end()
  process.exit(0)
}

if (!APPLY) {
  console.log(`\ndry run — ${pending} function(s) would be patched. Re-run with --apply to write.`)
  await client.end()
  process.exit(0)
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const backupDir = path.join('scripts', 'exposure-fn-backups')
fs.mkdirSync(backupDir, { recursive: true })
for (const r of rows) {
  if (r.def.includes('IF v_outstanding < 1')) continue
  // Short name: the food function's 12-argument signature overruns Windows' path limit.
  const name = `${r.proname}_${r.oid}_PRE-atomic-residue-${stamp}.sql`
  fs.writeFileSync(path.join(backupDir, name), r.def)
  console.log('backed up', name)
}

await client.query(fs.readFileSync('migrations/zzz-atomic-order-loan-residue-tolerance.sql', 'utf8'))
console.log('applied migrations/zzz-atomic-order-loan-residue-tolerance.sql')

const after = await load()
let bad = 0
for (const r of after) {
  const ok = r.def.includes('IF v_outstanding < 1') && r.def.includes('v_outstanding := 0;')
  if (!ok) bad += 1
  console.log(`${ok ? 'ok     ' : 'FAIL   '} ${r.proname}(${r.args})`)
}

await client.end()
process.exit(bad ? 1 : 0)
