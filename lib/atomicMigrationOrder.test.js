// lib/atomicMigrationOrder.test.js — the migrations that define the food and
// RAM atomic order functions all use CREATE OR REPLACE, so the file NAME
// decides which rule the database ends up with. That is how a fix can be
// silently undone: a later file that pastes the old "v_outstanding > 0" savings
// check back in would restore the kobo bug for every food and RAM order.
//
// migrations/zzz-atomic-order-loan-residue-tolerance.sql clamps the live
// definitions and sorts after everything that defines them. This test fails if
// that stops being true.
import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const MIGRATIONS = join(process.cwd(), 'migrations')
const CLAMP = 'zzz-atomic-order-loan-residue-tolerance.sql'
const FUNCTIONS = ['create_food_order_atomic', 'check_ram_exposure_atomic']

const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()
const sql = new Map(files.map((f) => [f, readFileSync(join(MIGRATIONS, f), 'utf8')]))
// CREATE OR REPLACE only: fix-advisor-quick-wins.sql also names these
// functions, but in ALTER FUNCTION … SET search_path, which defines nothing.
const defines = (file, fn) =>
  new RegExp(`CREATE OR REPLACE FUNCTION\\s+(?:public\\.)?${fn}\\s*\\(`).test(sql.get(file) || '')

describe('atomic order function migrations', () => {
  it('ends on a file that clamps both functions', () => {
    expect(sql.has(CLAMP)).toBe(true)
    const patch = sql.get(CLAMP)
    expect(patch).toContain('IF v_outstanding < 1 THEN')
    for (const fn of FUNCTIONS) expect(patch).toContain(fn)
  })

  for (const fn of FUNCTIONS) {
    it(`${fn}: is defined, and never redefined after the clamp`, () => {
      const defs = files.filter((f) => defines(f, fn))
      expect(defs.length).toBeGreaterThan(0)
      // A definition named after the clamp would win on replay and drop the
      // sub-₦1 tolerance — exactly the regression this guards.
      expect(defs.filter((f) => f > CLAMP)).toEqual([])
    })
  }
})
