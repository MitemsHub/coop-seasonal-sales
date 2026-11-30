import { describe, it, expect } from 'vitest'
import { facilityAvailable } from './foodLoanMath'

// Regression tests for the facility (grace) pool rule that replaced the
// once-per-cycle "Facility has already been used for this member in the
// current cycle." guard — the bug that rejected A22772's second loan order
// while inside their limit. See docs/loan-policy-walkthrough-2026-10-20.md.
//
// The pool is now charged only for borrowing above savings × 5 (retirees:
// above savings), the rule check_exhibition_exposure_atomic uses — so a
// member whose borrowing never passed that ceiling has not touched the pool.
describe('facilityAvailable', () => {
  it('returns 0 when no facility cap is configured', () => {
    expect(facilityAvailable({ baseEligible: 100, graceCap: 0, cycleLoanUsed: 0 })).toBe(0)
  })

  it('rides flat while savings still support borrowing (base > 0)', () => {
    // A22772's first-order case: base ₦7,856 with ₦88,822 already used —
    // base already nets out cycle usage through exposure, so pool stays flat.
    expect(
      facilityAvailable({
        baseEligible: 7856,
        graceCap: 300000,
        cycleLoanUsed: 88822,
        savingsPower: 13089663,
        outstandingLoans: 13081807,
      })
    ).toBe(300000)
  })

  it('charges the pool only for the borrowing above savings × 5 (A22772 second order)', () => {
    // A22772 on the live figures: savings ₦2,617,933 (× 5 = ₦13,089,663),
    // outstanding ₦13,251,442 (loans ₦12,993,744 + this year's food ₦257,698),
    // ₦287,334 of loan orders this cycle. ₦161,779 of that borrowing is above
    // the ceiling, so ₦161,779 of the ₦300,000 pool is spent — not the whole
    // ₦287,334, which charged the member twice for the space they used first.
    expect(
      facilityAvailable({
        baseEligible: 0,
        graceCap: 300000,
        cycleLoanUsed: 287334,
        savingsPower: 13089663,
        outstandingLoans: 13251442,
      })
    ).toBe(138221)
  })

  it('charges the pool only for the part of this cycle above savings × 5', () => {
    // ₦50,000 of borrowing sits above the ceiling, so ₦50,000 of the pool is
    // spent — not the whole ₦200,000 taken this cycle.
    expect(
      facilityAvailable({
        baseEligible: 0,
        graceCap: 300000,
        cycleLoanUsed: 200000,
        savingsPower: 300000,
        outstandingLoans: 350000,
      })
    ).toBe(250000)
  })

  it('caps the pool charge at the borrowing it can have paid for', () => {
    // The pool can never pay for more than this cycle's borrowing, even when
    // older loans are far past the ceiling.
    expect(
      facilityAvailable({
        baseEligible: 0,
        graceCap: 300000,
        cycleLoanUsed: 40000,
        savingsPower: 300000,
        outstandingLoans: 900000,
      })
    ).toBe(260000)
  })

  it('floors at 0 — never a negative pool', () => {
    expect(
      facilityAvailable({
        baseEligible: 0,
        graceCap: 300000,
        cycleLoanUsed: 300000,
        savingsPower: 300000,
        outstandingLoans: 600000,
      })
    ).toBe(0)
    expect(
      facilityAvailable({
        baseEligible: 0,
        graceCap: 300000,
        cycleLoanUsed: 400000,
        savingsPower: 300000,
        outstandingLoans: 900000,
      })
    ).toBe(0)
  })

  it('tolerates missing / non-numeric inputs', () => {
    expect(facilityAvailable({ baseEligible: 0 })).toBe(0)
    expect(facilityAvailable({ baseEligible: 0, graceCap: 100000, cycleLoanUsed: null })).toBe(100000)
    expect(facilityAvailable({ baseEligible: 0, graceCap: 100000, cycleLoanUsed: undefined })).toBe(100000)
  })
})
