// app/api/admin/exhibition/products/[id]/route.test.js
// Approving a product, or renaming one, must recompute its stand's shelves at
// write time. If that call is ever dropped, products still reach the shop (the
// catalogue's repair loop fills them in a moment later), so nothing looks broken
// — which is exactly why this needs a test: the regression would be invisible.
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/lib/supabaseServer', () => ({ createClient: vi.fn() }))
vi.mock('@/lib/validation', () => ({
  validateSession: vi.fn(async () => ({ valid: true, session: { role: 'admin' } })),
  sanitizeString: (value, opts = {}) => String(value ?? '').trim().slice(0, opts.maxLength || 10000),
}))
vi.mock('@/lib/exhibitionShelfKeys', () => ({
  refreshVendorShelfKeys: vi.fn(async () => ({ updated: 1, shelves: {} })),
  refreshVendorShelfKeysQuietly: vi.fn(async () => ({ updated: 1, shelves: {} })),
}))
vi.mock('@/lib/notifyStandFollowers', () => ({ notifyStandFollowers: vi.fn(async () => {}) }))
vi.mock('@/lib/exhibitionProductImages', () => ({ cleanProductImages: (urls) => (Array.isArray(urls) ? urls : []) }))

import { PATCH } from './route'
import { createClient } from '@/lib/supabaseServer'
import { refreshVendorShelfKeysQuietly } from '@/lib/exhibitionShelfKeys'

const STAND_ID = 41
const PRODUCT = {
  id: 9,
  cycle_id: 1,
  vendor_id: STAND_ID,
  name: 'Ankara two-piece',
  status: 'draft',
  approval_status: 'pending',
  vendor_price: 12000,
  pending_vendor_price: null,
  discount_pct: 0,
  pending_discount_pct: null,
}

// A stand-in for the Supabase client: enough of the query builder for these two
// paths, and a record of the writes so the test can read them.
function mockSupabase({ product = PRODUCT } = {}) {
  const writes = { updates: [], inserts: [] }
  const builder = (table) => {
    const query = {
      select: () => query,
      eq: () => query,
      in: () => query,
      limit: () => query,
      maybeSingle: async () => ({ data: product, error: null }),
      single: async () => ({ data: { ...product, ...(writes.updates.at(-1)?.payload || {}) }, error: null }),
      update: (payload) => {
        writes.updates.push({ table, payload })
        return query
      },
      insert: async (payload) => {
        writes.inserts.push({ table, payload })
        return { data: null, error: null }
      },
      then: (resolve, reject) => Promise.resolve({ data: null, error: null }).then(resolve, reject),
    }
    return query
  }
  return { client: { from: (table) => builder(table) }, writes }
}

const request = (payload) =>
  new Request('http://localhost/api/admin/exhibition/products/9', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })

describe('PATCH /api/admin/exhibition/products/[id] — shelves at write time', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("recomputes the stand's shelves when a product is approved", async () => {
    const { client, writes } = mockSupabase()
    createClient.mockReturnValue(client)

    const res = await PATCH(request({ approval_action: 'approve' }), { params: { id: '9' } })
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body.approved).toBe(true)
    expect(refreshVendorShelfKeysQuietly).toHaveBeenCalledTimes(1)
    expect(refreshVendorShelfKeysQuietly).toHaveBeenCalledWith(expect.anything(), STAND_ID)
    // The product becomes sellable on this write, so the shelf must be recomputed
    // for the listing the shop will now show.
    expect(writes.updates[0].payload).toMatchObject({ status: 'active', approval_status: 'approved' })
  })

  it("recomputes the stand's shelves when an admin renames a product", async () => {
    const { client, writes } = mockSupabase()
    createClient.mockReturnValue(client)

    const res = await PATCH(request({ name: 'Ankara two-piece, indigo' }), { params: { id: '9' } })

    expect(res.status).toBe(200)
    expect(refreshVendorShelfKeysQuietly).toHaveBeenCalledTimes(1)
    expect(refreshVendorShelfKeysQuietly).toHaveBeenCalledWith(expect.anything(), STAND_ID)
    expect(writes.updates[0].payload).toMatchObject({ name: 'Ankara two-piece, indigo' })
  })

  it('leaves the shelves alone for an edit that cannot move them', async () => {
    const { client } = mockSupabase()
    createClient.mockReturnValue(client)

    const res = await PATCH(request({ vendor_price: 15000 }), { params: { id: '9' } })

    expect(res.status).toBe(200)
    expect(refreshVendorShelfKeysQuietly).not.toHaveBeenCalled()
  })
})
