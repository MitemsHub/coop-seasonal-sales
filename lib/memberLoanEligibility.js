// lib/memberLoanEligibility.js
// The member's savings/loan arithmetic, in one place. The food checkout, the
// food eligibility route, RAM eligibility, RAM checkout and both
// counter-invoice routes all ask the same questions and used to spell out the
// same sums — which is how a rounding residue once had to be fixed five times.
//
//   outstanding  = members.loans + loan exposure (pending/posted orders)
//   savings room = ½ savings − Savings exposure, and only while no loan is out
//   borrowing    = min(savings × multiplier, global limit) − outstanding
//
// A residue under one naira is interest rounding, not a loan: it reads ₦0 on
// every screen, so it is clamped to zero before it can take Savings away.
// migrations/zzz-loan-residue-tolerance.sql applies the same clamp in SQL, and
// lib/foodLoanMath.js spends the same rounding on the facility pool.

/** A sub-₦1 balance is interest rounding, not a loan. */
const LOAN_RESIDUE = 1

/** The only place the clamp is written down. */
function outstandingOf(loans, loanExposure = 0) {
  const total = Number(loans || 0) + Number(loanExposure || 0)
  return total < LOAN_RESIDUE ? 0 : total
}

/**
 * True when the member really owes a loan — false for a rounding residue.
 * The counter-invoice routes use this to decide whether to offer Savings.
 *
 * @param {number|string} loans – members.loans
 * @returns {boolean}
 */
export function hasOutstandingLoan(loans) {
  return outstandingOf(loans) > 0
}

/**
 * Savings room and borrowing room, from figures the caller has already read.
 * `loanPower` is savings × 5, or savings alone for retirees: each route keeps
 * its own rule (category code, grade) for deciding that.
 *
 * @param {object} args
 * @param {number|string} [args.savings] – members.savings
 * @param {number|string} [args.loans] – members.loans
 * @param {number|string} [args.loanExposure] – Loan orders already counted
 * @param {number|string} [args.savingsExposure] – Savings orders already counted
 * @param {number|string} [args.loanPower] – savings × 5, or savings for retirees
 * @param {number|string} [args.globalLimit] – members.global_limit (0 = none)
 * @returns {{ outstandingLoansTotal: number, savingsEligible: number, baseEligible: number }}
 */
export function memberLoanEligibility({
  savings = 0,
  loans = 0,
  loanExposure = 0,
  savingsExposure = 0,
  loanPower = 0,
  globalLimit = 0,
}) {
  const outstandingLoansTotal = outstandingOf(loans, loanExposure)

  // Any outstanding loan (core + exposure) blocks Savings. Otherwise the
  // member gets half their savings, less what Savings orders already hold.
  const savingsEligible = outstandingLoansTotal > 0
    ? 0
    : Math.max(0, 0.5 * Number(savings || 0) - Number(savingsExposure || 0))

  // min(savings × 5, global limit) FIRST, then what is already borrowed comes
  // off the ceiling — the order the atomic functions use. Capping afterwards
  // let a member with a large existing loan see the whole limit as free room.
  const power = Number(loanPower || 0)
  const limit = Number(globalLimit || 0)
  const ceiling = limit > 0 ? Math.min(power, limit) : power

  return {
    outstandingLoansTotal,
    savingsEligible,
    baseEligible: Math.max(0, ceiling - outstandingLoansTotal),
  }
}
