import { describe, it, expect } from 'vitest'
import { hasOutstandingLoan, memberLoanEligibility } from './memberLoanEligibility'

// The savings/loan rule used by food checkout, food eligibility, RAM
// eligibility, RAM checkout and both counter-invoice routes. It is mirrored in
// SQL by check_exhibition_exposure_atomic (migrations/zzz-loan-residue-
// tolerance.sql) and by the atomic food/RAM functions
// (migrations/zzz-atomic-order-loan-residue-tolerance.sql).
//
// The kobo bug: a member carrying a few kobo of interest rounding was read as
// "has an outstanding loan", which zeroed their savings allowance and refused
// Savings at the counter (A21900, ₦0.25 on file). These tests pin the clamp in
// place so the rule cannot drift back.
const A21900_SAVINGS = 916399.89
const A21900_LOANS = 0.25

// The outstanding figure as the routes see it.
const outstanding = (loans, loanExposure = 0) =>
  memberLoanEligibility({ loans, loanExposure }).outstandingLoansTotal

describe('the sub-naira residue clamp', () => {
  it('reads a residue under one naira as zero', () => {
    expect(outstanding(A21900_LOANS)).toBe(0)
    expect(outstanding(0.91)).toBe(0) // R17921
    expect(outstanding(0.999999)).toBe(0)
    expect(outstanding(0, 0.4)).toBe(0)
  })

  it('treats one naira as a loan — the tolerance is strictly under ₦1', () => {
    expect(outstanding(1)).toBe(1)
    expect(hasOutstandingLoan(0.999999)).toBe(false)
    expect(hasOutstandingLoan(1)).toBe(true)
  })

  it('still counts real exposure behind a residue', () => {
    expect(outstanding(A21900_LOANS, 5000)).toBeCloseTo(5000.25, 2)
  })

  it('tolerates missing or non-numeric balances', () => {
    expect(outstanding(null, undefined)).toBe(0)
    expect(outstanding(undefined, null)).toBe(0)
  })
})

describe('hasOutstandingLoan — the counter-invoice gate', () => {
  it('lets a residue member choose Savings', () => {
    expect(hasOutstandingLoan(A21900_LOANS)).toBe(false)
    expect(hasOutstandingLoan(0.91)).toBe(false)
  })

  it('refuses Savings only for a real loan', () => {
    expect(hasOutstandingLoan(120000)).toBe(true)
  })
})

describe('memberLoanEligibility — a residue member keeps their savings room', () => {
  it('matches A21900 on the live figures', () => {
    const e = memberLoanEligibility({
      savings: A21900_SAVINGS,
      loans: A21900_LOANS,
      loanExposure: 0,
      savingsExposure: 0,
      loanPower: A21900_SAVINGS * 5,
      globalLimit: 22000000,
    })
    expect(e.outstandingLoansTotal).toBe(0)
    expect(e.savingsEligible).toBeCloseTo(458199.945, 3) // ½ savings
    expect(e.baseEligible).toBeCloseTo(4581999.45, 2) // min(5×, global limit)
  })

  it('does not let the residue shave the borrowing room either', () => {
    const base = {
      savings: A21900_SAVINGS,
      loanExposure: 0,
      savingsExposure: 0,
      loanPower: A21900_SAVINGS * 5,
      globalLimit: 22000000,
    }
    const residue = memberLoanEligibility({ ...base, loans: A21900_LOANS })
    const clean = memberLoanEligibility({ ...base, loans: 0 })
    expect(residue.baseEligible).toBe(clean.baseEligible)
    expect(residue.savingsEligible).toBe(clean.savingsEligible)
  })

  it('subtracts Savings exposure from the ½-savings room', () => {
    const e = memberLoanEligibility({ savings: 400000, loans: 0, savingsExposure: 50000, loanPower: 2000000 })
    expect(e.savingsEligible).toBe(150000)
  })
})

describe('memberLoanEligibility — an outstanding loan closes Savings', () => {
  it('zeroes the savings allowance but leaves the borrowing room alone', () => {
    const e = memberLoanEligibility({ savings: 500000, loans: 120000, loanPower: 2500000, globalLimit: 0 })
    expect(e.outstandingLoansTotal).toBe(120000)
    expect(e.savingsEligible).toBe(0)
    expect(e.baseEligible).toBe(2380000)
  })

  it('zeroes savings on loan exposure even when members.loans is clean', () => {
    const e = memberLoanEligibility({ savings: 500000, loans: 0, loanExposure: 90000, loanPower: 2500000 })
    expect(e.outstandingLoansTotal).toBe(90000)
    expect(e.savingsEligible).toBe(0)
  })
})

describe('memberLoanEligibility — retiree rule and the global limit', () => {
  it('caps a retiree at savings alone, not savings × 5', () => {
    const retiree = memberLoanEligibility({ savings: 100000, loans: 0, loanPower: 100000, globalLimit: 0 })
    const active = memberLoanEligibility({ savings: 100000, loans: 0, loanPower: 500000, globalLimit: 0 })
    expect(retiree.baseEligible).toBe(100000)
    expect(active.baseEligible).toBe(500000)
  })

  it('applies the global limit when it is the lower ceiling', () => {
    expect(
      memberLoanEligibility({ savings: 5000000, loans: 0, loanPower: 25000000, globalLimit: 22000000 }).baseEligible,
    ).toBe(22000000)
    expect(
      memberLoanEligibility({ savings: 100000, loans: 0, loanPower: 100000, globalLimit: 60000 }).baseEligible,
    ).toBe(60000)
  })

  it('caps first, then subtracts what is already owed', () => {
    // 5 × savings = ₦5m, global limit ₦4m → ceiling ₦4m, less ₦300k owed.
    const e = memberLoanEligibility({ savings: 1000000, loans: 300000, loanPower: 5000000, globalLimit: 4000000 })
    expect(e.baseEligible).toBe(3700000)
  })

  it('floors the borrowing room at zero', () => {
    const e = memberLoanEligibility({ savings: 100000, loans: 900000, loanPower: 500000, globalLimit: 0 })
    expect(e.outstandingLoansTotal).toBe(900000)
    expect(e.baseEligible).toBe(0)
  })
})
