// scripts/verify-atomic-migration-chain.mjs
//
// lib/atomicMigrationOrder.test.js only proves a statement about FILE NAMES: no
// migration sorting after the clamp redefines the food and RAM atomic
// functions. This proves the thing that actually matters — replay the chain in
// name order and read back what a fresh database would be left with.
//
// Order applied: every CREATE OR REPLACE in name order, then the search_path
// settings those files apply, then zzz-atomic-order-loan-residue-tolerance.sql
// last. Settings go after the creates because fix-advisor-quick-wins.sql alters
// a RAM signature that a later file creates. The whole replay runs in one
// transaction and is always rolled back.
//
//   node scripts/verify-atomic-migration-chain.mjs
//
// Needs SUPABASE_DB_URL in .env.local.

import fs from 'node:fs'
import path from 'node:path'
import dotenv from 'dotenv'
dotenv.config({ path: '.env.local' })

const PATCH = 'zzz-atomic-order-loan-residue-tolerance.sql'
const FUNCTIONS = ['create_food_order_atomic', 'check_ram_exposure_atomic']
const NAME = '(create_food_order_atomic|check_ram_exposure_atomic)'
const CREATE = new RegExp(`CREATE OR REPLACE FUNCTION (?:public\\.)?${NAME}\\s*\\(`, 'i')
const ALTER = new RegExp(`^ALTER FUNCTION (?:public\\.)?${NAME}\\s*\\(`, 'i')
// Bodies close with `$function$`, `$$` or `$patch$` on a line of its own;
// `AS $$` never matches because it does not start the line.
const END = /^\$[A-Za-z_0-9]*\$;?\s*$/
const CLAMP = 'IF v_outstanding < 1 THEN'
const norm = (sql) => sql.replace(/\s+/g, ' ').trim()

// Every CREATE block and ALTER statement for the two functions, in file order.
// A file may define both, so scan for every occurrence rather than the first.
function extract(file) {
  const lines = fs.readFileSync(path.join('migrations', file), 'utf8').split(/\r?\n/)
  const found = []
  for (let i = 0; i < lines.length; i += 1) {
    if (ALTER.test(lines[i])) {
      found.push({ file, creates: false, sql: lines[i] })
      continue
    }
    if (!CREATE.test(lines[i])) continue
    const end = lines.findIndex((line, j) => j > i && END.test(line))
    // A file that names the function but cannot be replayed must never be
    // quietly left out of the chain: that is how a file that overwrites the
    // fix would go unnoticed.
    if (end < 0) throw new Error(`${file}: body not readable to its closing delimiter`)
    found.push({ file, creates: true, sql: lines.slice(i, end + 1).join('\n') })
    i = end
  }
  return found
}

const steps = fs
  .readdirSync('migrations')
  .filter((f) => f.endsWith('.sql'))
  .sort()
  .flatMap(extract)

const creates = steps.filter((s) => s.creates)
const alters = steps.filter((s) => !s.creates)

console.log('replay order:')
for (const s of [...creates, ...alters]) console.log(`  ${s.file} → ${s.creates ? 'definition' : 'search_path'}`)
console.log(`  ${PATCH} → sub-₦1 clamp`)

if (!process.env.SUPABASE_DB_URL) {
  console.log('\nno SUPABASE_DB_URL — nothing to replay against')
  process.exitCode = 1
} else {
  const pg = (await import('pg')).default
  const client = new pg.Client({ connectionString: process.env.SUPABASE_DB_URL, ssl: false })
  await client.connect()

  const readDefs = async () => {
    const { rows } = await client.query(
      `select p.proname,
              pg_get_function_identity_arguments(p.oid) as args,
              pg_get_functiondef(p.oid) as def
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname = any($1)
        order by p.proname, p.oid`,
      [FUNCTIONS],
    )
    return rows
  }

  let bad = 0
  await client.query('BEGIN')
  try {
    const deployed = await readDefs()
    for (const s of [...creates, ...alters]) await client.query(s.sql)
    await client.query(fs.readFileSync(path.join('migrations', PATCH), 'utf8'))
    const chained = await readDefs()

    const clampIndex = (def) => def.indexOf(CLAMP)
    const clampBefore = (def) => clampIndex(def) >= 0 && clampIndex(def) < def.indexOf('v_savings_eligible :=')

    const checks = {
      'both functions exist after the replay': FUNCTIONS.every((fn) => chained.some((r) => r.proname === fn)),
      'every definition carries the sub-naira clamp': chained.every((r) => clampIndex(r.def) >= 0),
      // Present is not enough: it has to run before the savings decision.
      'the clamp runs before the savings decision': chained.every((r) => clampBefore(r.def)),
    }
    // Parity with the database for every signature they share: proves the files
    // on disk really do produce the function that is running.
    for (const r of chained) {
      const live = deployed.find((d) => d.proname === r.proname && d.args === r.args)
      if (!live) continue
      const same = norm(r.def) === norm(live.def)
      checks[`${r.proname}(${r.args}) matches the deployed definition`] = same
      if (!same) {
        const a = norm(live.def).split(' ')
        const b = norm(r.def).split(' ')
        const at = a.findIndex((w, i) => w !== b[i])
        console.log(`\n  first difference in ${r.proname}(${r.args}):`)
        console.log(`    deployed: ${a.slice(Math.max(0, at - 3), at + 6).join(' ')}`)
        console.log(`    replay:   ${b.slice(Math.max(0, at - 3), at + 6).join(' ')}`)
      }
    }

    console.log('')
    for (const [label, ok] of Object.entries(checks)) {
      console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${label}`)
      if (!ok) bad += 1
    }
  } finally {
    await client.query('ROLLBACK')
    console.log('\n  (replay rolled back — database unchanged)')
  }

  await client.end()
  console.log(bad ? `\nFAILED: ${bad} check(s)` : '\nOK: a fresh database in name order ends on the clamped definition')
  if (bad) process.exitCode = 1
}
