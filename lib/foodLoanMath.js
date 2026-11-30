// lib/foodLoanMath.js
// Facility (grace) pool arithmetic shared by /api/orders,
// /api/members/eligibility — and mirrored by create_food_order_atomic (SQL).
//
// Policy (2026-10-27, replacing the once-per-cycle "Facility has already
// been used" guard):
//   The facility is a per-cycle pool (graceCap) for members whose savings
//   no longer support borrowing (baseEligible = 0). While savings still
//   support the loan (baseEligible > 0) the base already nets out this
//   cycle's usage through cross-module exposure, so the pool rides flat.
//   Once base hits 0 the pool is the member's remaining room.
//
// 2026-11-30: the pool is charged only for the borrowing ABOVE savings × 5
// (retirees: above savings), the rule check_exhibition_exposure_atomic uses.
// Charging it the season's whole borrowing took the money twice — once out of
// the savings space the order used up, and again out of the pool. A member
// whose borrowing never passed savings × 5 has therefore not touched the pool
// at all, and several orders remain allowed while they are inside it.
export function facilityAvailable({
  baseEligible,
  graceCap,
  cycleLoanUsed,
  savingsPower = 0,
  outstandingLoans = 0,
}) {
  const grace = Number(graceCap || 0)
  if (!(grace > 0)) return 0
  if (Number(baseEligible || 0) > 0) return grace

  // What this cycle's borrowing adds beyond the savings ceiling. Missing
  // inputs read as 0, so a caller that has no ceiling to give leaves the pool
  // whole rather than inventing usage against it.
  const excess = Math.max(0, Number(outstandingLoans || 0) - Number(savingsPower || 0))
  const poolUsed = Math.min(Number(cycleLoanUsed || 0), excess)
  return Math.max(0, grace - poolUsed)
}
