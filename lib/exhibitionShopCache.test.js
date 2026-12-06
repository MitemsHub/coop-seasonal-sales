// lib/exhibitionShopCache.test.js
// The shop's shell is shared through Vercel's Data Cache, with a process memo
// in front and the database behind. What matters here is that the shared
// layer is actually used, that the memo does not re-read per request, and
// that a cache outage falls back to the database instead of failing the shop.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ cache: 'pass' }))
const rpc = vi.hoisted(() => vi.fn())

vi.mock('next/cache', () => ({
  unstable_cache:
    (fn) =>
    async (...args) => {
      if (state.cache === 'fail') throw new Error('Data Cache unavailable')
      return fn(...args)
    },
}))

vi.mock('./supabaseServer', () => ({
  createClient: () => ({
    rpc,
    from: () => ({ select: () => ({ limit: async () => ({ data: [], error: null }) }) }),
  }),
}))

const shell = { cycle: { id: 1, name: 'COOP EXHIBITION 2026' }, branches: [{ id: 37 }], vendors: [], categories: [] }

async function load() {
  vi.resetModules()
  return import('./exhibitionShopCache')
}

beforeEach(() => {
  rpc.mockReset()
  state.cache = 'pass'
})

describe('getShopShell', () => {
  it('reads the shell once, then serves it from the process memo', async () => {
    rpc.mockResolvedValue({ data: shell, error: null })
    const { getShopShell } = await load()

    const first = await getShopShell()
    const second = await getShopShell()

    expect(rpc).toHaveBeenCalledTimes(1)
    expect(rpc).toHaveBeenCalledWith('exhibition_shop_shell')
    expect(first).toMatchObject({ ok: true, source: 'shared', shell })
    expect(second).toMatchObject({ ok: true, source: 'memo' })
  })

  it('falls back to the database when the shared cache is down', async () => {
    state.cache = 'fail'
    rpc.mockResolvedValue({ data: shell, error: null })
    const { getShopShell } = await load()

    const res = await getShopShell()

    expect(res).toMatchObject({ ok: true, source: 'direct', shell })
    expect(rpc).toHaveBeenCalledTimes(1)
  })

  it('returns the database error instead of throwing, so the route can explain it', async () => {
    rpc.mockResolvedValue({ data: null, error: { code: 'PGRST202', message: 'Could not find the function' } })
    const { getShopShell } = await load()

    const res = await getShopShell()

    expect(res.ok).toBe(false)
    expect(res.error.code).toBe('PGRST202')
  })
})

describe('getShopFacets', () => {
  it('caches per branch and passes the cycle and branch ids', async () => {
    rpc.mockResolvedValue({ data: { total: 9148, shelves: [] }, error: null })
    const { getShopFacets } = await load()

    await getShopFacets(1, 37)
    const again = await getShopFacets(1, 37)
    await getShopFacets(1, 38)

    expect(again.source).toBe('memo')
    expect(rpc).toHaveBeenCalledTimes(2)
    expect(rpc).toHaveBeenNthCalledWith(1, 'exhibition_catalog_facets', { p_cycle_id: 1, p_branch_id: 37 })
    expect(rpc).toHaveBeenNthCalledWith(2, 'exhibition_catalog_facets', { p_cycle_id: 1, p_branch_id: 38 })
  })
})
