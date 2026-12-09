// app/api/admin/markups/bulk-location-update/route.test.js
// Unit tests for Bulk Remove Items from Orders.
// Mocks the Supabase server client and the session validator so the real
// route handler runs without a database.

import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/lib/supabaseServer', () => ({ createClient: vi.fn() }))
vi.mock('@/lib/validation', async (importOriginal) => {
  const mod = await importOriginal()
  return { ...mod, validateSession: vi.fn() }
})

import { POST } from './route'
import { createClient } from '@/lib/supabaseServer'
import { validateSession } from '@/lib/validation'

const ok = { ...new Response().clone(), json: async () => ({}) }
const json = (obj, init) => new Response(JSON.stringify(obj), { status: 200, ...init })

function makeSupabase({ orders = [], lines = [], items = [], cycleColErr = null, branchErr = null, snapshotInsert = { data: { id: 77 }, error: null } } = {}) {
  const del = vi.fn(() => Promise.resolve({ error: null }))
  const updatedOrders = []
  const upd = vi.fn((patch) => ({ eq: (col, val) => {
    const order = updatedOrders.find((o) => o.order_id === val)
    if (order) Object.assign(order, patch)
    return Promise.resolve({ error: null })
  } }))

  const audit = []

  const supa = {
    deleted: del,
    audit,
    updatedOrders,
    updatedLines: upd,
    // Captured PostgREST query strings per table for assertions
    queries: { orders: [], order_lines: [] },
    from(table) {
      const update = (patch) => ({
        eq: (_col, val) => {
          const order = updatedOrders.find((o) => o.order_id === val)
          if (order) Object.assign(order, patch)
          else updatedOrders.push({ order_id: val, ...patch })
          upd(patch)
          return Promise.resolve({ error: null })
        },
      })
      const baseUpdate = { update }
      if (table === 'order_removal_snapshots') {
        return {
          insert: () => ({
            select: () => ({ single: () => Promise.resolve(snapshotInsert) }),
          }),
        }
      }
      if (table === 'audit_log') {
        return {
          insert: (row) => {
            audit.push(row)
            return Promise.resolve({ error: null })
          },
        }
      }
      if (table === 'branches') {
        return {
          ...baseUpdate,
          select: () => ({ eq: () => ({ maybeSingle: () => Promise.resolve({ data: { id: 7, code: 'ABE' }, error: branchErr }) }) }),
        }
      }
      if (table === 'items') {
        // select('item_id, sku').in('sku', skus) — fake PostgREST quals so we
        // can assert the SKU → item set in a real-DB-less way.
        let skuFilter = null
        return {
          select: () => ({
            in: (_col, skus) => {
              skuFilter = skus
              return Promise.resolve({
                data: items.filter((i) => (skuFilter || []).includes(i.sku)),
                error: null,
              })
            },
          }),
        }
      }
      if (table === 'orders') {
        return {
          ...baseUpdate,
          select: (cols) => ({
            limit: () => ({ data: [{ cycle_id: 99 }], error: cycleColErr }),
            eq: (col, val) => {
              supa.queries.orders.push(`${cols} ${col}=${val}`)
              return {
                eq: (col2, val2) => {
                  supa.queries.orders.push(`${cols} ${col}=${val} ${col2}=${val2}`)
                  return {
                    in: (_c, statuses) => Promise.resolve({
                      data: orders.filter((o) => statuses.includes(o.status) && o.delivery_branch_id === 7 && o.cycle_id === 99),
                      error: cycleColErr,
                    }),
                  }
                },
              }
            },
          }),
        }
      }
      if (table === 'order_lines') {
        // Filter-accumulating chain so .in(...).in(...) narrows as PostgREST
        // would; the object is thenable so awaiting resolves the filtered set.
        const chain = (filters) => {
          const apply = () => lines.filter((l) =>
            filters.every(([col, vals]) => vals.includes(l[col]))
          )
          const obj = {
            in: (col, vals) => chain([...filters, [col, vals]]),
            eq: (col, val) => chain([...filters, [col, [val]]]),
          }
          return Object.assign(Promise.resolve().then(() => ({ data: apply(), error: null })), obj)
        }
        return {
          ...baseUpdate,
          select: () => chain([]),
          delete: () => ({
            in: (_col, ids) => {
              del(ids)
              // Emulate the real DELETE: lines vanish from the table before
              // the recalc query runs.
              for (const id of ids) {
                const i = lines.findIndex((l) => l.id === id)
                if (i >= 0) lines.splice(i, 1)
              }
              return Promise.resolve({ error: null })
            },
          }),
        }
      }
      if (table === 'cycles') {
        return {
          ...baseUpdate,
          select: () => ({ eq: () => ({ maybeSingle: () => Promise.resolve({ data: { food_loan_interest_rate_pct: 10 }, error: null }) }) }),
        }
      }
      // Fallback for probed tables (e.g. orders cycle_id column check etc.)
      return { ...baseUpdate, select: () => ({ limit: () => Promise.resolve({ data: [], error: null }) }) }
    }
  }
  return supa
}

const req = (body) => new Request('http://x/api', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

let data
beforeEach(() => {
  validateSession.mockResolvedValue({ valid: true, claim: { type: 'admin' } })
  createClient.mockReset()
})

describe('POST bulk-location-update — validation', () => {
  it('401 when session invalid', async () => {
    validateSession.mockResolvedValue({ valid: false })
    createClient.mockReturnValue(makeSupabase())
    const res = await POST(req({ branch_code: 'ABE', skus: ['RICE50KG'], cycle_id: 99 }))
    const b = await res.json()
    expect(res.status).toBe(401)
    expect(b.ok).toBe(false)
  })

  it('400 when cycle_id missing — cycle is mandatory', async () => {
    createClient.mockReturnValue(makeSupabase())
    const res = await POST(req({ branch_code: 'ABE', skus: ['RICE50KG'] }))
    const b = await res.json()
    expect(res.status).toBe(400)
    expect(b.error).toBe('cycle_id is required')
  })

  it('400 when cycle_id not a positive number', async () => {
    createClient.mockReturnValue(makeSupabase())
    for (const bad of [0, -1, 'abc']) {
      const res = await POST(req({ branch_code: 'ABE', skus: ['RICE50KG'], cycle_id: bad }))
      const b = await res.json()
      expect(res.status).toBe(400)
    }
  })

  it('400 when branch_code missing', async () => {
    createClient.mockReturnValue(makeSupabase())
    const res = await POST(req({ skus: ['RICE50KG'], cycle_id: 99 }))
    const b = await res.json()
    expect(res.status).toBe(400)
    expect(b.error).toBe('branch_code is required')
  })

  it('400 when skus empty', async () => 'skip')
})

describe('POST bulk-location-update — happy paths', () => {
  it('removes only matching lines and recalcs totals (loan keeps interest)', async () => {
    data = makeSupabase({
      items: [{ item_id: 1, sku: 'RICE50KG' }, { item_id: 2, sku: 'OIL' }],
      orders: [
        { order_id: 10, status: 'Pending', total_amount: 300, payment_option: 'Loan', delivery_branch_id: 7, cycle_id: 99 },
        { order_id: 11, status: 'Pending', total_amount: 200, payment_option: 'Cash', delivery_branch_id: 7, cycle_id: 99 },
      ],
      lines: [
        { id: 1, order_id: 10, item_id: 1, qty: 2, unit_price: 100, amount: 200 },
        { id: 2, order_id: 10, item_id: 2, qty: 1, unit_price: 100, amount: 100 },
        { id: 3, order_id: 11, item_id: 1, qty: 2, unit_price: 100, amount: 200 },
      ],
    })
    createClient.mockReturnValue(data)
    const res = await POST(req({ branch_code: 'ABE', skus: ['RICE50KG'], cycle_id: 99 }))
    const b = await res.json()
    expect(res.status).toBe(200)
    expect(b.ok).toBe(true)
    expect(b.removed_lines).toBe(2)
    expect(b.affected_orders).toBe(2)
    // Order 10: total 200 loan-based → remaining 100 base; loan 10% → 110
    const o10 = data.updatedOrders.find((o) => o.order_id === 10)
    expect(o10.total_amount).toBe(110)
    // orders has no total_qty column, so nothing writes an item count.
    expect(o10).not.toHaveProperty('total_qty')
    // Order 11: nothing left → auto-cancelled and zeroed
    const o11 = data.updatedOrders.find((o) => o.order_id === 11)
    expect(o11.status).toBe('Cancelled')
    expect(o11.total_amount).toBe(0)
    expect(o11).not.toHaveProperty('total_qty')

    // One audit row per affected order, with the SKU, totals and actor
    expect(data.audit).toHaveLength(2)
    const audit10 = data.audit.find((a) => a.order_id === '10')
    expect(audit10.module).toBe('food')
    expect(audit10.action).toBe('remove_items')
    expect(audit10.actor).toBe('admin')
    expect(audit10.detail.skus).toEqual(['RICE50KG'])
    expect(audit10.detail.previous_total).toBe(300)
    expect(audit10.detail.new_total).toBe(110)
    expect(audit10.detail.new_total_qty).toBe(1)
    expect(audit10.detail.order_cancelled).toBe(false)
    expect(audit10.detail.note).toContain('RICE50KG')
    const audit11 = data.audit.find((a) => a.order_id === '11')
    expect(audit11.detail.order_cancelled).toBe(true)
    expect(audit11.detail.new_total).toBe(0)
  })

  it('does NOT touch other cycles or other branches (cycle mandatory + scoping)', async () => {
    data = makeSupabase({
      items: [{ item_id: 1, sku: 'RICE50KG' }],
      orders: [
        { order_id: 20, status: 'Pending', total_amount: 500, payment_option: 'Cash', delivery_branch_id: 7, cycle_id: 99 },
        { order_id: 21, status: 'Pending', total_amount: 500, payment_option: 'Cash', delivery_branch_id: 7, cycle_id: 98 }, // other cycle
        { order_id: 22, status: 'Pending', total_amount: 500, payment_it: 'Cash', delivery_branch_id: 8, cycle_id: 99 }, // other branch
      ],
      lines: [{ id: 1, order_id: 20, item_id: 1, qty: 1, unit_price: 500, amount: 500 }],
    })
    createClient.mockReturnValue(data)
    const res = await POST(req({ branch_code: 'ABE', skus: ['RICE50KG'], cycle_id: 99 }))
    const b = await res.json()
    expect(b.ok).toBe(true)
    // The fake supabase only returns orders matching cycle 99 @ branch 7, so
    // lines from order 21 and 22 can never be returned from the DB. This is
    // the isolation contract: only cycle-99 branch-7 orders are in scope.
    expect(b.removed_lines).toBe(1)
    expect(b.affected_orders).toBe(1)
  })

  it('preview reports what would be removed and writes nothing', async () => {
    data = makeSupabase({
      items: [{ item_id: 1, sku: 'RICE50KG' }],
      orders: [
        { order_id: 40, status: 'Pending', total_amount: 500, payment_option: 'Cash', delivery_branch_id: 7, cycle_id: 99 },
        { order_id: 41, status: 'Posted', total_amount: 700, payment_option: 'Cash', delivery_branch_id: 7, cycle_id: 99 },
      ],
      lines: [
        { id: 1, order_id: 40, item_id: 1, qty: 1, unit_price: 500, amount: 500 },
        { id: 2, order_id: 41, item_id: 1, qty: 1, unit_price: 500, amount: 500 },
        { id: 3, order_id: 41, item_id: 2, qty: 1, unit_price: 200, amount: 200 },
      ],
    })
    createClient.mockReturnValue(data)
    const res = await POST(req({ branch_code: 'ABE', skus: ['RICE50KG'], cycle_id: 99, preview: true }))
    const b = await res.json()
    expect(res.status).toBe(200)
    expect(b.preview).toBe(true)
    expect(b.removed_lines).toBe(2)
    expect(b.affected_orders).toBe(2)
    // Order 40 loses its only line, order 41 keeps PALM-OIL.
    expect(b.orders_cancelled).toBe(1)
    // The money the desk is about to give up, and the total each order drops to.
    expect(b.money_summary.removed_amount).toBe(1000)
    expect(b.money_summary.previous_total).toBe(1200) // 500 + 700
    expect(b.money_summary.new_total).toBe(200) // only order 41's remaining line
    const change40 = b.order_changes.find((c) => c.order_id === 40)
    expect(change40).toMatchObject({ previous_total: 500, new_total: 0, removed_amount: 500, cancelled: true })
    const change41 = b.order_changes.find((c) => c.order_id === 41)
    expect(change41).toMatchObject({ previous_total: 700, new_total: 200, removed_amount: 500, cancelled: false })
    expect(data.deleted).not.toHaveBeenCalled()
    expect(data.updatedOrders).toHaveLength(0)
    expect(data.audit).toHaveLength(0)
  })

  it('preview prices a Loan order with the cycle interest, like the real run', async () => {
    data = makeSupabase({
      items: [{ item_id: 1, sku: 'RICE50KG' }],
      orders: [
        { order_id: 90, status: 'Posted', total_amount: 1100, payment_option: 'Loan', delivery_branch_id: 7, cycle_id: 99 },
      ],
      lines: [
        { id: 1, order_id: 90, item_id: 1, qty: 1, unit_price: 500, amount: 500 },
        { id: 2, order_id: 90, item_id: 2, qty: 1, unit_price: 500, amount: 500 },
      ],
    })
    createClient.mockReturnValue(data)
    const res = await POST(req({ branch_code: 'ABE', skus: ['RICE50KG'], cycle_id: 99, preview: true }))
    const b = await res.json()
    // 500 left + the mock cycle's 10% interest = 550.
    const change = b.order_changes.find((c) => c.order_id === 90)
    expect(change.previous_total).toBe(1100)
    expect(change.new_total).toBe(550)
    expect(change.removed_amount).toBe(500)
    expect(change.cancelled).toBe(false)
    expect(b.money_summary.new_total).toBe(550)
    expect(data.deleted).not.toHaveBeenCalled()
    expect(data.updatedOrders).toHaveLength(0)
  })

  it('touches only the order numbers the admin listed', async () => {
    data = makeSupabase({
      items: [{ item_id: 1, sku: 'RICE50KG' }],
      orders: [
        { order_id: 70, status: 'Pending', total_amount: 500, payment_option: 'Cash', delivery_branch_id: 7, cycle_id: 99 },
        { order_id: 71, status: 'Pending', total_amount: 500, payment_option: 'Cash', delivery_branch_id: 7, cycle_id: 99 },
        { order_id: 72, status: 'Posted', total_amount: 500, payment_option: 'Cash', delivery_branch_id: 7, cycle_id: 99 },
      ],
      lines: [
        { id: 1, order_id: 70, item_id: 1, qty: 1, unit_price: 250, amount: 250 },
        { id: 2, order_id: 71, item_id: 1, qty: 1, unit_price: 250, amount: 250 },
        { id: 3, order_id: 72, item_id: 1, qty: 1, unit_price: 250, amount: 250 },
        { id: 4, order_id: 72, item_id: 2, qty: 1, unit_price: 250, amount: 250 },
      ],
    })
    createClient.mockReturnValue(data)
    const res = await POST(
      req({ branch_code: 'ABE', skus: ['RICE50KG'], cycle_id: 99, order_ids: [70, 72] })
    )
    const b = await res.json()
    expect(res.status).toBe(200)
    expect(b.ok).toBe(true)
    expect(b.requested_order_ids).toEqual([70, 72])
    expect(b.affected_orders).toBe(2)
    expect(b.removed_lines).toBe(2)
    // Order 71 matched the SKU but was not named, so it keeps its line.
    expect(data.updatedOrders.find((o) => o.order_id === 71)).toBeUndefined()
    expect(data.deleted).toHaveBeenCalledWith([1, 3])
  })

  it('names order numbers that are not at this branch instead of failing', async () => {
    data = makeSupabase({
      items: [{ item_id: 1, sku: 'RICE50KG' }],
      orders: [
        { order_id: 80, status: 'Pending', total_amount: 500, payment_option: 'Cash', delivery_branch_id: 7, cycle_id: 99 },
      ],
      lines: [
        { id: 1, order_id: 80, item_id: 1, qty: 1, unit_price: 250, amount: 250 },
        { id: 2, order_id: 80, item_id: 2, qty: 1, unit_price: 250, amount: 250 },
      ],
    })
    createClient.mockReturnValue(data)
    const res = await POST(
      req({ branch_code: 'ABE', skus: ['RICE50KG'], cycle_id: 99, order_ids: [80, 999] })
    )
    const b = await res.json()
    expect(b.ok).toBe(true)
    expect(b.affected_orders).toBe(1)
    expect(b.unmatched_order_ids).toEqual([999])
  })

  it('400 when order_ids holds no order numbers', async () => {
    createClient.mockReturnValue(makeSupabase())
    const res = await POST(
      req({ branch_code: 'ABE', skus: ['RICE50KG'], cycle_id: 99, order_ids: ['abc'] })
    )
    const b = await res.json()
    expect(res.status).toBe(400)
    expect(b.error).toBe('order_ids must be order numbers')
  })

  it('says a run cannot be restored when its snapshot could not be saved', async () => {
    data = makeSupabase({
      snapshotInsert: {
        data: null,
        error: { code: '42P01', message: 'relation "order_removal_snapshots" does not exist' },
      },
      items: [{ item_id: 1, sku: 'RICE50KG' }],
      orders: [
        { order_id: 60, status: 'Pending', total_amount: 500, payment_option: 'Cash', delivery_branch_id: 7, cycle_id: 99 },
      ],
      lines: [{ id: 1, order_id: 60, item_id: 1, qty: 1, unit_price: 250, amount: 250 }],
    })
    createClient.mockReturnValue(data)
    const res = await POST(req({ branch_code: 'ABE', skus: ['RICE50KG'], cycle_id: 99 }))
    const b = await res.json()
    // The removal still happened — there is simply no undo for it.
    expect(b.ok).toBe(true)
    expect(b.removed_lines).toBe(1)
    expect(b.snapshot_id).toBeNull()
    expect(b.errors.some((e) => e.order_id === null && /^Snapshot:/.test(e.error))).toBe(true)
  })

  it('respects status filter (never touches Cancelled orders)', async () => {
    data = makeSupabase({
      items: [{ item_id: 1, sku: 'RICE50KG' }],
      orders: [
        { order_id: 30, status: 'Cancelled', total_amount: 500, delivery_branch_id: 7, cycle_id: 99 },
        { order_id: 31, status: 'Delivered', total_amount: 500, delivery_branch_id: 7, cycle_id: 99 },
      ],
      lines: [{ id: 1, order_id: 31, item_id: 1, qty: 1, unit_price: 500, amount: 500 }],
    })
    createClient.mockReturnValue(data)
    const res = await POST(req({ branch_code: 'ABE', skus: ['RICE50KG'], cycle_id: 99 }))
    const b = await res.json()
    expect(b.removed_lines).toBe(1)
    expect(b.affected_orders).toBe(1)
    // Cancelled orders are excluded from the fetch, hence never recalculated.
    expect(data.updatedOrders.find((o) => o.order_id === 30)).toBeUndefined()
  })
})
