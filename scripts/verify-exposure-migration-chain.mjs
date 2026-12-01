// scripts/verify-exposure-migration-chain.mjs
//
// The twelve migrations that define check_exhibition_exposure_atomic all use
// CREATE OR REPLACE, so whichever one runs last is the rule the whole app
// enforces. That makes file NAME the thing that decides it, and a fix named
// after a file it must beat is silently undone.
//
// This replays every definition in name order inside a single transaction and
// proves the database finishes on the file that is meant to be last. Nothing is
// committed — the transaction is always rolled back.
//
//   node scripts/verify-exposure-migration-chain.mjs
//
// The static half (which file sorts last) needs no database; the replay needs
// SUPABASE_DB_URL in .env.local.
import fs from 'node:fs'
import path from 'node:path'
import dotenv from 'dotenv'
dotenv.config({ path: '.env.local' })

const FINAL = 'zzz-loan-residue-tolerance.sql'
const START = /CREATE OR REPLACE FUNCTION (?:public\.)?check_exhibition_exposure_atomic/i
// Files are written with either `$function$` or a bare `$$`, and both close on
// a line of their own — `AS $$` never matches, since it does not start the line.
const END = /^\$[A-Za-z_0-9]*\$;?\s*$/

const extract = (file) => {
  const lines = fs.readFileSync(path.join('migrations', file), 'utf8').split(/\r?\n/)
  const start = lines.findIndex((l) => START.test(l))
  if (start < 0) return null
  const end = lines.findIndex((l, i) => i > start && END.test(l))
  // A file that names the function and reads as a definition but cannot be
  // replayed must never be quietly left out of the chain: that is precisely
  // how a file that overwrites the fix would go unnoticed.
  if (end < 0) throw new Error(`${file} defines the function but its body could not be read to the closing delimiter`)
  return lines.slice(start, end + 1).join('\n')
}

const defs = fs
  .readdirSync('migrations')
  .filter((f) => f.endsWith('.sql'))
  .sort()
  .map((file) => ({ file, sql: extract(file) }))
  .filter((d) => d.sql)

console.log(`definitions of check_exhibition_exposure_atomic, in the order they apply:`)
for (const d of defs) console.log(`  ${d.file}`)

let bad = 0
const last = defs[defs.length - 1]
if (last?.file !== FINAL) {
  console.log(`FAIL: ${last?.file || '(none)'} defines the function after ${FINAL}`)
  bad++
}

if (!process.env.SUPABASE_DB_URL) {
  console.log('\nno SUPABASE_DB_URL — ordering checked, replay skipped')
} else {
  const pg = (await import('pg')).default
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
  await client.query('BEGIN')
  try {
    const applied = await readDef()
    for (const d of defs) await client.query(d.sql)
    const chained = await readDef()

    const checks = {
      'finishes on the fixed pool arithmetic': chained.includes('v_pool_used := LEAST(v_cycle_loan_total, GREATEST(0, -v_space))'),
      'the grade pool subtracts only the excess': chained.includes('v_loan_eligible := GREATEST(0, v_grace - v_pool_used)'),
      'a refusal carries the figures': chained.includes("'loanEligible', GREATEST(0, v_loan_eligible)"),
      'a sub-naira residue is not a loan': chained.includes('IF v_outstanding < 1 THEN'),
      'same definition as the one deployed': chained.replace(/\s+/g, ' ') === applied.replace(/\s+/g, ' '),
    }
    console.log('')
    for (const [label, ok] of Object.entries(checks)) {
      console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${label}`)
      if (!ok) bad++
    }
  } finally {
    await client.query('ROLLBACK')
    console.log('  (replay rolled back — database unchanged)')
  }
  await client.end()
}

console.log(bad ? `\nFAILED: ${bad} check(s)` : '\nOK: a fresh database in name order ends on the fixed definition')
if (bad) process.exitCode = 1
