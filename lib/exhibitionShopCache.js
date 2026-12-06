// lib/exhibitionShopCache.js
// The part of the shop that is the same for everyone at a pickup location —
// the season, the selling branches, the categories, the stands — and the
// facet counts per branch.
//
// It used to live in a module-level Map, which is per server instance. A
// member whose first request landed on a cold Vercel instance therefore paid
// the shell read again: measured on the live site, a new instance spent
// 370-600ms on the shell on top of the page read, and the shop's first load
// was 1.45s. Keeping the same 30 seconds of freshness in Vercel's Data Cache
// instead makes the shell shared by every instance of the deployment in the
// region, so a cold instance starts with it already there and only the page
// read reaches Postgres.
//
//   memo (this process, 30s)  →  Data Cache (all instances, 30s)  →  Postgres
//
// The 30s matches the browser cache on the catalogue response
// (next.config.js), so sharing it wider cannot make the shop staler than it
// already is. A database failure is thrown (so it is never stored and served
// for 30 seconds) and surfaced to the route; a cache failure falls back to
// the database, because an outage of a cache must never break the shop.
import { revalidateTag, unstable_cache } from 'next/cache'
import { createClient } from './supabaseServer'
import { vendorForList } from './exhibitionStandList'

export const SHOP_SHELL_TTL_SECONDS = 30
const MEMO_TTL_MS = SHOP_SHELL_TTL_SECONDS * 1000
const SHOP_TAG = 'exhibition-shop'
const MEMO_MAX_KEYS = 16

const memo = new Map()

function readMemo(key) {
  const hit = memo.get(key)
  if (!hit) return null
  if (Date.now() - hit.at > MEMO_TTL_MS) {
    memo.delete(key)
    return null
  }
  return hit.value
}

function writeMemo(key, value) {
  if (memo.size >= MEMO_MAX_KEYS) memo.delete(memo.keys().next().value)
  memo.set(key, { value, at: Date.now() })
}

// A database failure is thrown, not returned, so the shared cache never
// stores it: a transient error must not stay served for the next 30 seconds.
// `fromDb` lets the caller tell it apart from a cache failure, which is
// retried straight against the database.
class ShopReadError extends Error {
  constructor(error) {
    super(error?.message || 'Failed to load the exhibition')
    this.code = String(error?.code || '')
    this.fromDb = true
  }
}

// ── Shell ──────────────────────────────────────────────────────────────
async function readShell() {
  const supabase = createClient()
  const { data, error } = await supabase.rpc('exhibition_shop_shell')
  if (error) throw new ShopReadError(error)
  return data || {}
}

const shellFromCache = unstable_cache(readShell, ['exhibition-shop-shell'], {
  revalidate: SHOP_SHELL_TTL_SECONDS,
  tags: [SHOP_TAG],
})

/**
 * The shared shop shell. Returns { ok, shell, source } or { ok: false, error,
 * source }; source is 'memo' | 'shared' | 'direct' and is reported in
 * Server-Timing so the next slowdown can be attributed instead of guessed.
 */
export async function getShopShell() {
  const cached = readMemo('shell')
  if (cached) return { ok: true, shell: cached, source: 'memo' }

  let shell
  let source = 'shared'
  try {
    shell = await shellFromCache()
  } catch (e) {
    if (e?.fromDb) return { ok: false, error: { code: e.code, message: e.message }, source }
    // The Data Cache itself is unavailable (local server, or an outage).
    source = 'direct'
    try {
      shell = await readShell()
    } catch (e2) {
      return { ok: false, error: { code: String(e2?.code || ''), message: e2?.message || 'Failed to load the exhibition' }, source }
    }
  }
  writeMemo('shell', shell)
  return { ok: true, shell, source }
}

/**
 * Drop both copies after a write the shop must see (a shelf repair, for
 * instance). The next request rebuilds them from the database.
 */
export function invalidateShopCache() {
  memo.clear()
  try {
    revalidateTag(SHOP_TAG)
  } catch {
    // Outside a request scope (a warm-up at boot, a script) there is nothing
    // to revalidate; the memo clear alone is enough there.
  }
}

// ── Facets ─────────────────────────────────────────────────────────────
const facetReaders = new Map()

function facetReader(cycleId, branchId) {
  const key = `${cycleId}:${branchId}`
  let reader = facetReaders.get(key)
  if (!reader) {
    reader = unstable_cache(
      async () => {
        const supabase = createClient()
        const { data, error } = await supabase.rpc('exhibition_catalog_facets', {
          p_cycle_id: cycleId,
          p_branch_id: branchId,
        })
        if (error) throw new ShopReadError(error)
        return data || {}
      },
      ['exhibition-shop-facets', String(cycleId), String(branchId)],
      { revalidate: SHOP_SHELL_TTL_SECONDS, tags: [SHOP_TAG] }
    )
    if (facetReaders.size >= 24) facetReaders.clear()
    facetReaders.set(key, reader)
  }
  return reader
}

/** Shelf counts, price bounds and per-stand counts for one branch. */
export async function getShopFacets(cycleId, branchId) {
  const key = `facets:${cycleId}:${branchId}`
  const cached = readMemo(key)
  if (cached) return { ok: true, facets: cached, source: 'memo' }

  let facets
  let source = 'shared'
  try {
    facets = await facetReader(cycleId, branchId)()
  } catch (e) {
    source = 'direct'
    try {
      const supabase = createClient()
      const { data, error } = await supabase.rpc('exhibition_catalog_facets', {
        p_cycle_id: cycleId,
        p_branch_id: branchId,
      })
      if (error) throw new ShopReadError(error)
      facets = data || {}
    } catch (e2) {
      return { ok: false, error: { code: String(e2?.code || ''), message: e2?.message || 'Facets unavailable' }, source }
    }
  }
  writeMemo(key, facets)
  return { ok: true, facets, source }
}

// ── The featured rail's stands ─────────────────────────────────────────
// The rail is the same list for everyone at a pickup location and does not
// change as the member scrolls, so it is its own request (and its own cache)
// rather than 26KB riding on every catalogue page.
const railReaders = new Map()

function railReader(cycleId, branchId) {
  const key = `${cycleId}:${branchId}`
  let reader = railReaders.get(key)
  if (!reader) {
    reader = unstable_cache(
      async () => {
        const shell = await getShopShell()
        if (!shell.ok) throw new ShopReadError(shell.error || {})
        const vendors = shell.shell?.vendors || []
        // Stands with a product here. When the facet read fails every stand is
        // kept, so an outage thins the counts, not the rail.
        const facets = await getShopFacets(cycleId, branchId)
        const selling = new Set(
          (Array.isArray(facets.facets?.vendors) ? facets.facets.vendors : [])
            .map((v) => Number(v.id))
            .filter((id) => id > 0)
        )
        const list = selling.size ? vendors.filter((v) => selling.has(Number(v.id))) : vendors
        return list.map(vendorForList)
      },
      ['exhibition-stands-rail', String(cycleId), String(branchId)],
      { revalidate: SHOP_SHELL_TTL_SECONDS, tags: [SHOP_TAG] }
    )
    if (railReaders.size >= 24) railReaders.clear()
    railReaders.set(key, reader)
  }
  return reader
}

/** The rail's stand list for one branch: { ok, stands, source }. */
export async function getStandsRail(cycleId, branchId) {
  const key = `rail:${cycleId}:${branchId}`
  const cached = readMemo(key)
  if (cached) return { ok: true, stands: cached, source: 'memo' }
  try {
    const stands = await railReader(cycleId, branchId)()
    writeMemo(key, stands)
    return { ok: true, stands, source: 'shared' }
  } catch (e) {
    if (e?.fromDb) return { ok: false, error: { code: e.code, message: e.message }, source: 'shared' }
    // The Data Cache is unavailable: build the list straight from the database.
    try {
      const shell = await getShopShell()
      if (!shell.ok) throw new Error(shell.error?.message || 'Failed to load the exhibition')
      const vendors = shell.shell?.vendors || []
      const facets = await getShopFacets(cycleId, branchId)
      const selling = new Set(
        (Array.isArray(facets.facets?.vendors) ? facets.facets.vendors : [])
          .map((v) => Number(v.id))
          .filter((id) => id > 0)
      )
      const stands = (selling.size ? vendors.filter((v) => selling.has(Number(v.id))) : vendors).map(vendorForList)
      writeMemo(key, stands)
      return { ok: true, stands, source: 'direct' }
    } catch (e2) {
      return { ok: false, error: { message: e2?.message || 'Failed to load stands' }, source: 'direct' }
    }
  }
}

// ── Cold-start warm ────────────────────────────────────────────────────
// Started when this module is first evaluated, i.e. during the instance's
// cold start and before the member's request is handled: the shell and the
// branch facets land in the shared cache, and one cheap read wakes the
// Postgres/PostgREST connection the page read will reuse instead of opening
// it in the member's request.
async function touchDatabase() {
  try {
    const supabase = createClient()
    await supabase.from('exhibition_products').select('id').limit(1)
  } catch {}
}

export async function prewarmShop() {
  try {
    const shell = await getShopShell()
    if (!shell.ok) return { ok: false, source: shell.source }
    const cycleId = Number(shell.shell?.cycle?.id || 0)
    const branches = Array.isArray(shell.shell?.branches) ? shell.shell.branches : []
    await touchDatabase()
    let facets = 0
    for (const branch of branches.slice(0, 4)) {
      const branchId = Number(branch?.id || 0)
      if (!branchId || !cycleId) continue
      const res = await getShopFacets(cycleId, branchId)
      if (res.ok) facets++
    }
    return { ok: true, branches: branches.length, facets, source: shell.source }
  } catch {
    return { ok: false }
  }
}

// Never during the build (the route is imported while pages are collected and
// a build must not talk to the live database) and never in unit tests.
if (!process.env.VITEST && process.env.NEXT_PHASE !== 'phase-production-build') {
  prewarmShop().catch(() => {})
}
