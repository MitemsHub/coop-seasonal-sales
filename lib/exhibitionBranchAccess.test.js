import { describe, expect, it } from 'vitest'
import { describeBranchParticipation, loadBranchAccess } from './exhibitionBranchAccess'

const NOW = Date.parse('2026-12-05T12:00:00Z')
const DAY_MS = 24 * 60 * 60 * 1000
// loadBranchAccess reads the real clock, so the season it falls back to has to
// sit around today rather than a fixed date. A hard-coded window silently
// expired on 06 Dec 2026 and made "inside the season" assertions read as closed.
const SEASON = {
  starts_at: new Date(Date.now() - 6 * DAY_MS).toISOString(),
  ends_at: new Date(Date.now() + DAY_MS).toISOString(),
}

const row = (patch = {}) => ({
  status: 'live',
  opens_at: null,
  closes_at: null,
  ...patch,
})

describe('describeBranchParticipation', () => {
  it('treats a branch with no row as participating (pre-migration behaviour)', () => {
    const access = describeBranchParticipation(null, NOW)
    expect(access.openForOrders).toBe(true)
    expect(access.effectiveStatus).toBe('live')
  })

  it('falls back to the season window for a branch with no row', () => {
    const ended = describeBranchParticipation(null, NOW, { opens_at: SEASON.starts_at, closes_at: '2026-12-05T00:00:00Z' })
    expect(ended.openForOrders).toBe(false)
    expect(ended.reason).toMatch(/Selling ended/)

    const upcoming = describeBranchParticipation(null, NOW, { opens_at: '2026-12-08T00:00:00Z', ends_at: '2026-12-14T00:00:00Z' })
    expect(upcoming.openForOrders).toBe(false)
    expect(upcoming.effectiveStatus).toBe('planned')
  })

  it('lets a branch with its own window outlive the season dates', () => {
    const lagos = row({ opens_at: '2026-12-08T00:00:00Z', closes_at: '2026-12-14T00:00:00Z', status: 'planned' })
    const access = describeBranchParticipation(lagos, Date.parse('2026-12-09T12:00:00Z'), SEASON)
    expect(access.openForOrders).toBe(true)
    expect(access.effectiveStatus).toBe('live')
  })

  it('takes orders for a live branch with no window', () => {
    expect(describeBranchParticipation(row(), NOW).openForOrders).toBe(true)
  })

  it('names the closing day in the co-op timezone, not the server\'s', () => {
    // 23:59:59Z on 5 Dec is already 6 Dec in Lagos; the badge must not say 5 Dec
    // while the window column says 6 Dec.
    const access = describeBranchParticipation(row({ closes_at: '2026-12-05T23:59:59Z' }), NOW)
    expect(access.reason).toMatch(/06 Dec 2026/)
  })

  it('stops orders once the branch selling window ends, without closing the branch', () => {
    const access = describeBranchParticipation(row({ closes_at: '2026-12-05T00:00:00Z' }), NOW)
    expect(access.openForOrders).toBe(false)
    expect(access.effectiveStatus).toBe('live')
    expect(access.reason).toMatch(/Selling ended/)
  })

  it('opens a planned branch automatically on its start date', () => {
    const access = describeBranchParticipation(row({ status: 'planned', opens_at: '2026-12-01T00:00:00Z' }), NOW)
    expect(access.openForOrders).toBe(true)
    expect(access.effectiveStatus).toBe('live')
  })

  it('keeps a planned branch closed before its start date', () => {
    const access = describeBranchParticipation(row({ status: 'planned', opens_at: '2026-12-08T00:00:00Z' }), NOW)
    expect(access.openForOrders).toBe(false)
    expect(access.effectiveStatus).toBe('planned')
    expect(access.reason).toMatch(/Opens/)
  })

  it('keeps a planned branch with no dates as a draft', () => {
    const access = describeBranchParticipation(row({ status: 'planned' }), NOW)
    expect(access.openForOrders).toBe(false)
    expect(access.reason).toMatch(/set a start date/)
  })

  it('keeps a planned branch whose window already ended closed', () => {
    const access = describeBranchParticipation(
      row({ status: 'planned', opens_at: '2026-11-01T00:00:00Z', closes_at: '2026-11-10T00:00:00Z' }),
      NOW
    )
    expect(access.openForOrders).toBe(false)
    expect(access.effectiveStatus).toBe('planned')
    expect(access.reason).toMatch(/Window ended/)
  })

  it('does not take orders while a live branch is before its start date', () => {
    const access = describeBranchParticipation(row({ opens_at: '2026-12-08T00:00:00Z' }), NOW)
    expect(access.openForOrders).toBe(false)
    expect(access.effectiveStatus).toBe('planned')
  })

  it('stops new orders while winding down', () => {
    const access = describeBranchParticipation(row({ status: 'winding_down' }), NOW)
    expect(access.openForOrders).toBe(false)
    expect(access.effectiveStatus).toBe('winding_down')
    expect(access.reason).toMatch(/pending orders can still be approved and delivered/)
  })

  it('stops new orders when closed', () => {
    const access = describeBranchParticipation(row({ status: 'closed' }), NOW)
    expect(access.openForOrders).toBe(false)
    expect(access.effectiveStatus).toBe('closed')
  })

  it('falls back to planned for an unknown stored status', () => {
    expect(describeBranchParticipation(row({ status: 'paused' }), NOW).effectiveStatus).toBe('planned')
  })
})

describe('loadBranchAccess', () => {
  // Minimal stand-in for the supabase client: one table, one filter, one shape.
  const client = (response) => {
    const chain = {
      from: () => chain,
      select: () => chain,
      eq: () => Promise.resolve(response),
    }
    return chain
  }

  it('answers per branch with the cycle window as the fallback', async () => {
    const supabase = client({
      data: [
        { branch_id: 1, status: 'live', opens_at: null, closes_at: null },
        { branch_id: 2, status: 'winding_down', opens_at: null, closes_at: null },
      ],
      error: null,
    })
    const accessFor = await loadBranchAccess(supabase, { id: 7, starts_at: '2026-11-30T00:00:00Z', ends_at: SEASON.ends_at })

    expect(accessFor(1).openForOrders).toBe(true)
    expect(accessFor(2).openForOrders).toBe(false)
    // No row for branch 3: legacy participation inside the season's dates.
    expect(accessFor(3).openForOrders).toBe(true)
  })

  it('treats a missing table as no participation data (deploy ahead of the migration)', async () => {
    const supabase = client({ data: null, error: { code: '42P01', message: 'relation does not exist' } })
    const accessFor = await loadBranchAccess(supabase, { id: 7, starts_at: SEASON.starts_at, ends_at: SEASON.ends_at })

    expect(accessFor(1).openForOrders).toBe(true)
  })
})
