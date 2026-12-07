// app/api/admin/exhibition/products/duplicate/route.test.js
// The copy-onto-another-stand write path, exercised against a mocked database:
// it must give every copy its own SKU for the target stand, carry the photos
// across, translate the shelf by name into the target season, skip what that
// stand already sells, and never copy an archived listing. Nothing here touches
// a real database — this is the test that decides whether the first live run on
// the Lagos stand is safe.
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/lib/supabaseServer', () => ({ createClient: vi.fn() }))
vi.mock('@/lib/validation', () => ({
  validateSession: vi.fn(async () => ({ valid: true, session: { role: 'admin' } })),
}))
vi.mock('@/lib/exhibitionShelfCategories', () => ({ ensureShelfCategories: vi.fn(async () => []) }))
vi.mock('@/lib/exhibitionShelfKeys', () => ({
  refreshVendorShelfKeysQuietly: vi.fn(async () => ({ updated: 1, shelves: {} })),
}))

import { POST } from './route'
import { createClient } from '@/lib/supabaseServer'
import { ensureShelfCategories } from '@/lib/exhibitionShelfCategories'
import { refreshVendorShelfKeysQuietly } from '@/lib/exhibitionShelfKeys'

const SOURCE_CYCLE = 1
const ABUJA = 1
const LAGOS = 38
// The stand products are being copied ONTO: a Lagos stand in the same season.
const TARGET = { id: 234, name: 'FIRST IMPRESSIONS', code: 'V0234', cycle_id: SOURCE_CYCLE, branch_id: LAGOS }

const ANKARA = {
  id: 11,
  cycle_id: SOURCE_CYCLE,
  vendor_id: 231,
  branch_id: ABUJA,
  category_id: 900,
  name: 'Ankara two-piece',
  description: 'Hand-sewn, indigo',
  unit: 'set',
  vendor_price: 12000,
  discount_pct: 5,
  qty: 4,
  image_url: 'img-a.webp',
  image_urls: ['img-a.webp', 'img-b.webp'],
  status: 'active',
}

const BEADED_BAG = {
  id: 12,
  cycle_id: SOURCE_CYCLE,
  vendor_id: 231,
  branch_id: ABUJA,
  category_id: 901,
  name: 'Beaded bag',
  description: '',
  unit: 'each',
  vendor_price: 7500,
  discount_pct: 0,
  qty: null,
  image_url: 'bag.webp',
  image_urls: ['bag.webp'],
  status: 'active',
}

const ARCHIVED = {
  ...BEADED_BAG,
  id: 13,
  name: 'Retired scarf',
  status: 'archived',
}

// A stand-in for the Supabase client, shaped to the exact chain the route
// builds. Reads are answered from the fixture by table + filters; every insert
// is recorded so the assertions can read the rows that would have been written.
function mockDb({ sources = [], target = TARGET, targetRows = [], categories = [], failChunk = false, failRowNames = [] } = {}) {
  const inserts = []
  const hasFilter = (q, op, col) => q.filters.some((f) => f[0] === op && f[1] === col)

  const answerList = (q) => {
    if (q.table === 'exhibition_products') {
      // Source products: the ids the admin ticked.
      if (hasFilter(q, 'in', 'id')) {
        const ids = q.filters.find((f) => f[0] === 'in' && f[1] === 'id')[2]
        return { data: sources.filter((p) => ids.includes(Number(p.id))), error: null }
      }
      // What the target stand already sells (the loop stops below 1000 rows).
      if (hasFilter(q, 'eq', 'vendor_id')) return { data: targetRows, error: null }
      // Column detection (select without filters) — the columns exist.
      return { data: [], error: null }
    }
    if (q.table === 'exhibition_categories') {
      const ids = (q.filters.find((f) => f[0] === 'in' && f[1] === 'id') || [])[2] || []
      return { data: categories.filter((c) => ids.includes(Number(c.id))), error: null }
    }
    return { data: [], error: null }
  }

  const from = (table) => {
    const q = { table, filters: [] }
    q.select = () => q
    q.eq = (col, val) => {
      q.filters.push(['eq', col, val])
      return q
    }
    q.in = (col, vals) => {
      q.filters.push(['in', col, vals])
      return q
    }
    q.order = () => q
    q.range = () => q
    q.limit = () => q
    q.maybeSingle = async () =>
      table === 'exhibition_vendors' ? { data: target, error: null } : { data: null, error: null }
    q.insert = async (payload) => {
      inserts.push({ table, payload })
      // A whole batch can be refused (a SKU taken by a parallel copy) while a
      // single row can still be un-writable on its own.
      if (Array.isArray(payload)) {
        return failChunk
          ? { data: null, error: { message: 'duplicate key value violates unique constraint "exhibition_products_cycle_id_vendor_id_sku_key"' } }
          : { data: null, error: null }
      }
      return failRowNames.includes(payload.name)
        ? { data: null, error: { message: `insert failed for "${payload.name}"` } }
        : { data: null, error: null }
    }
    q.then = (resolve, reject) => Promise.resolve(answerList(q)).then(resolve, reject)
    return q
  }

  return { client: { from }, inserts }
}

const request = (body) =>
  new Request('http://localhost/api/admin/exhibition/products/duplicate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })

const COPY = { ids: [ANKARA.id, BEADED_BAG.id], cycle_id: SOURCE_CYCLE, vendor_id: TARGET.id }

const rowsWritten = (inserts) => inserts.flatMap((i) => (Array.isArray(i.payload) ? i.payload : [i.payload]))

describe('POST /api/admin/exhibition/products/duplicate', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ensureShelfCategories.mockResolvedValue([])
  })

  it('copies a catalogue onto the target stand: new SKUs, the photos, the shelf by name', async () => {
    const { client, inserts } = mockDb({
      sources: [ANKARA, BEADED_BAG],
      // The stand already sells "Ankara scarf" (V0234-ANK-001), so the copy of
      // "Ankara two-piece" must continue that numbering instead of reusing 001.
      targetRows: [{ id: 500, name: 'Ankara scarf', sku: 'V0234-ANK-001' }],
      categories: [
        { id: 900, name: 'Fashion' },
        { id: 901, name: 'Shoes' },
      ],
    })
    // The target season's shelves are spelled differently on purpose.
    ensureShelfCategories.mockResolvedValue([
      { id: 501, name: 'fashion' },
      { id: 502, name: 'Home' },
    ])
    createClient.mockReturnValue(client)

    const res = await POST(request(COPY))
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body).toMatchObject({ ok: true, created: 2, skipped: [], failed: [] })

    const rows = rowsWritten(inserts)
    expect(rows).toHaveLength(2)

    const [ankara, bag] = rows
    // A copy belongs to the target stand and its branch, not the source's.
    expect(ankara).toMatchObject({
      cycle_id: SOURCE_CYCLE,
      vendor_id: TARGET.id,
      branch_id: LAGOS,
      name: 'Ankara two-piece',
      unit: 'set',
      vendor_price: 12000,
      discount_pct: 5,
      qty: 4,
      description: 'Hand-sewn, indigo',
      // Copied listings are the desk's own work, so they go on sale at once.
      status: 'active',
      approval_status: 'approved',
    })
    // New SKU for this stand, continuing its own sequence — never the source's.
    expect(ankara.sku).toBe('V0234-ANK-002')
    expect(bag.sku).toBe('V0234-BEA-001')
    expect(bag.qty).toBeNull() // "unlimited" stays unlimited

    // Photos are carried across, cover first.
    expect(ankara.image_url).toBe('img-a.webp')
    expect(ankara.image_urls).toEqual(['img-a.webp', 'img-b.webp'])
    expect(bag.image_urls).toEqual(['bag.webp'])

    // The shelf travels by name, so an id from the source season is never
    // written into the target season; an unknown shelf falls back to none.
    expect(ankara.category_id).toBe(501)
    expect(bag.category_id).toBeNull()

    // The target stand's shelves are recomputed once, for the whole stand.
    expect(refreshVendorShelfKeysQuietly).toHaveBeenCalledTimes(1)
    expect(refreshVendorShelfKeysQuietly).toHaveBeenCalledWith(expect.anything(), TARGET.id)
  })

  it('skips a product the target stand already sells, by name, and copies the rest', async () => {
    const { client, inserts } = mockDb({
      sources: [ANKARA, BEADED_BAG],
      // Same product, typed with different case and spacing on the other stand.
      targetRows: [{ id: 501, name: '  ankara TWO-PIECE ', sku: 'V0234-ANK-004' }],
      categories: [{ id: 900, name: 'Fashion' }],
    })
    createClient.mockReturnValue(client)

    const res = await POST(request(COPY))
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body.created).toBe(1)
    expect(body.skipped).toEqual([{ name: 'Ankara two-piece', reason: 'Already on this stand' }])
    const rows = rowsWritten(inserts)
    expect(rows).toHaveLength(1)
    expect(rows[0].name).toBe('Beaded bag')
  })

  it('reports a ticked product that no longer exists instead of dropping it', async () => {
    const { client, inserts } = mockDb({ sources: [ANKARA] })
    createClient.mockReturnValue(client)

    const res = await POST(request({ ids: [ANKARA.id, 999], cycle_id: SOURCE_CYCLE, vendor_id: TARGET.id }))
    const body = await res.json()

    // The missing id is a skip with a reason, so the desk is never told a copy
    // happened for a product that is gone.
    expect(res.status).toBe(200)
    expect(body.created).toBe(1)
    expect(body.skipped).toEqual([{ name: 'Product #999', reason: 'No longer exists' }])
    expect(rowsWritten(inserts)).toHaveLength(1)
  })

  it('never copies an archived listing, and writes nothing when that is all there is', async () => {
    const { client, inserts } = mockDb({ sources: [ARCHIVED] })
    createClient.mockReturnValue(client)

    const res = await POST(request({ ids: [ARCHIVED.id], cycle_id: SOURCE_CYCLE, vendor_id: TARGET.id }))
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body.created).toBe(0)
    expect(body.skipped).toEqual([
      { name: 'Retired scarf', reason: 'Archived — restore the original first' },
    ])
    expect(inserts).toHaveLength(0)
    expect(refreshVendorShelfKeysQuietly).not.toHaveBeenCalled()
  })

  it('recomputes the stand\'s shelves once, on the final batch only', async () => {
    // A full catalogue arrives in batches; refreshing the whole stand after
    // every batch would rewrite thousands of rows per request on a live season.
    const first = mockDb({ sources: [ANKARA] })
    createClient.mockReturnValue(first.client)

    const notFinal = await POST(request({ ids: [ANKARA.id], cycle_id: SOURCE_CYCLE, vendor_id: TARGET.id, final: false }))
    expect(notFinal.status).toBe(200)
    expect((await notFinal.json()).created).toBe(1)
    expect(refreshVendorShelfKeysQuietly).not.toHaveBeenCalled()

    const last = mockDb({ sources: [BEADED_BAG] })
    createClient.mockReturnValue(last.client)
    const final = await POST(request({ ids: [BEADED_BAG.id], cycle_id: SOURCE_CYCLE, vendor_id: TARGET.id, final: true }))
    expect(final.status).toBe(200)
    expect((await final.json()).created).toBe(1)
    expect(refreshVendorShelfKeysQuietly).toHaveBeenCalledTimes(1)
  })

  it('retries a refused chunk row by row and reports only the rows that failed', async () => {
    const { client, inserts } = mockDb({
      sources: [ANKARA, BEADED_BAG],
      failChunk: true,
      failRowNames: ['Beaded bag'],
    })
    createClient.mockReturnValue(client)

    const res = await POST(request(COPY))
    const body = await res.json()

    // The call still succeeds, and says exactly what did and did not land: the
    // desk must not read a partial copy as a clean one.
    expect(res.status).toBe(200)
    expect(body.ok).toBe(true)
    expect(body.created).toBe(1)
    expect(body.skipped).toEqual([])
    expect(body.failed).toEqual([
      { name: 'Beaded bag', error: 'insert failed for "Beaded bag"' },
    ])

    // One whole-batch attempt, then one insert per row in the same order.
    expect(inserts.map((i) => (Array.isArray(i.payload) ? 'chunk' : i.payload.name))).toEqual([
      'chunk',
      'Ankara two-piece',
      'Beaded bag',
    ])
    expect(inserts[0].payload).toHaveLength(2)
    // The row that did land still gets its shelf refreshed.
    expect(refreshVendorShelfKeysQuietly).toHaveBeenCalledTimes(1)
  })

  it('reports nothing created when every row of a refused chunk fails', async () => {
    const { client } = mockDb({
      sources: [ANKARA],
      failChunk: true,
      failRowNames: ['Ankara two-piece'],
    })
    createClient.mockReturnValue(client)

    const res = await POST(request({ ids: [ANKARA.id], cycle_id: SOURCE_CYCLE, vendor_id: TARGET.id }))
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body.created).toBe(0)
    expect(body.failed).toHaveLength(1)
    expect(refreshVendorShelfKeysQuietly).not.toHaveBeenCalled()
  })

  it('refuses a stand that is not in the season it was told to copy into', async () => {
    const { client, inserts } = mockDb({ sources: [ANKARA], target: { ...TARGET, cycle_id: 2 } })
    createClient.mockReturnValue(client)

    const res = await POST(request(COPY))
    const body = await res.json()

    expect(res.status).toBe(400)
    expect(body.ok).toBe(false)
    expect(inserts).toHaveLength(0)
  })
})
