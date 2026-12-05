// lib/exhibitionBranchAccess.js
// Per-branch participation inside one exhibition season.
//
// The cycle stays org-wide (one financial season: rates, caps, reports). A
// branch is a venue with its own lifecycle inside that season:
//
//   planned       set up, not selling yet (opens automatically at opens_at)
//   live          selling while inside its own window
//   winding_down  NO new orders, but the desk keeps approving, delivering,
//                 cancelling and paying vendors until the queue is clear
//   closed        no new orders; history and reports stay
//
// Only NEW ORDERS are gated. Approval/delivery/payout paths are gated by the
// cycle, never by this state (see lib/exhibitionCycleGuard.js), so a branch can
// wind down with orders still in flight.
//
// A branch with no row behaves exactly as it did before this feature existed
// (participating inside the season's own dates), so deploying ahead of the
// migration cannot empty any branch's shop.

export const BRANCH_PARTICIPATION_STATUSES = ['planned', 'live', 'winding_down', 'closed']

// States that take no new orders whatever their dates say.
const PAUSED_REASONS = {
  winding_down: 'No new orders — pending orders can still be approved and delivered',
  closed: 'Closed for this season — orders already placed stay in the desk queue',
}

function toTime(value) {
  if (!value) return null
  const t = new Date(value).getTime()
  return Number.isFinite(t) ? t : null
}

// Reasons are built on the server (UTC) and read in the admin's own timezone.
// Pinning the co-op's zone keeps both ends agreeing on the day: a window that
// closes at 23:59:59Z is 6 Dec in Lagos, not 5 Dec.
function fmtDate(value) {
  return new Date(value).toLocaleDateString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'Africa/Lagos',
  })
}

// What a stored row means right now. Never mutates the row: dates only decide
// whether the branch is taking orders, the stored status stays the admin's.
//
// seasonWindow (the cycle's starts_at/ends_at) applies only to a branch with no
// row: an unseeded branch keeps the pre-migration behaviour of selling inside
// the season's dates, while a branch with its own window — Lagos running a week
// after Abuja — is governed by that window alone. Without this, a cycle ending
// 06 Dec would refuse Lagos orders on 08 Dec.
export function describeBranchParticipation(row, now = Date.now(), seasonWindow = null) {
  const status = !row
    ? 'live' // no row = legacy branch: sell inside the season's window
    : BRANCH_PARTICIPATION_STATUSES.includes(String(row.status))
      ? String(row.status)
      : 'planned'

  const opensAt = row ? row.opens_at || null : seasonWindow?.opens_at ?? seasonWindow?.starts_at ?? null
  const closesAt = row ? row.closes_at || null : seasonWindow?.closes_at ?? seasonWindow?.ends_at ?? null
  const closed = { effectiveStatus: status, openForOrders: false }

  const paused = PAUSED_REASONS[status]
  if (paused) return { ...closed, reason: paused }

  const opens = toTime(opensAt)
  const closes = toTime(closesAt)

  // A planned branch opens itself at its start date, but with no date at all it
  // stays a draft: adding a branch must not put it on sale by accident.
  if (status === 'planned' && !opens) {
    return { ...closed, reason: 'Planned — set a start date and it opens itself' }
  }
  if (opens && now < opens) {
    return { ...closed, effectiveStatus: 'planned', reason: `Opens ${fmtDate(opensAt)}` }
  }
  if (closes && now >= closes) {
    // The selling window is over. A live branch stays live so nothing looks
    // falsely closed while the desk clears its queue; only new orders stop.
    return status === 'planned'
      ? { ...closed, reason: `Window ended ${fmtDate(closesAt)} — set a new window to reopen` }
      : { ...closed, reason: `Selling ended ${fmtDate(closesAt)} — finish pending orders, then wind down` }
  }
  return {
    effectiveStatus: 'live',
    openForOrders: true,
    reason:
      status === 'planned'
        ? `Opened on schedule (${fmtDate(opensAt)})`
        : closes
          ? `Selling until ${fmtDate(closesAt)}`
          : 'Open for orders',
  }
}

// Rows for a cycle → Map(branch_id → row). A missing table (deploy ahead of the
// migration) or a failed read yields an empty map, which callers treat as "no
// participation data", i.e. the legacy behaviour — a shop must not go dark
// because one read hiccuped.
async function loadParticipationRows(supabase, cycleId) {
  const id = Number(cycleId)
  const rows = new Map()
  if (!Number.isFinite(id) || id <= 0) return rows
  try {
    const { data, error } = await supabase
      .from('exhibition_cycle_branches')
      .select('branch_id, status, opens_at, closes_at')
      .eq('cycle_id', id)
    if (error) {
      const code = String(error.code || '')
      if (code !== '42P01' && code !== 'PGRST205') {
        console.error('Exhibition branch participation read failed:', error.message || error)
      }
      return rows
    }
    for (const row of data || []) rows.set(Number(row.branch_id), row)
    return rows
  } catch (e) {
    console.error('Exhibition branch participation read failed:', e?.message || e)
    return rows
  }
}

// The one thing every gate needs: "what does this branch mean for this cycle,
// right now?" Loaded once per request, then asked per branch.
export async function loadBranchAccess(supabase, cycle) {
  const rows = await loadParticipationRows(supabase, cycle?.id)
  const seasonWindow = cycle ? { opens_at: cycle.starts_at, closes_at: cycle.ends_at } : null
  const now = Date.now()
  return (branchId) => describeBranchParticipation(rows.get(Number(branchId)) || null, now, seasonWindow)
}
