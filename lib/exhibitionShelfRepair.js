// lib/exhibitionShelfRepair.js
// Puts a shelf on products that arrived without one.
//
// The shelf a product belongs on is decided in JavaScript from the stand's
// declaration, the listing's own words and the rest of that stand's products
// (lib/exhibitionShelf.js), so it is stored on the row by
// lib/exhibitionShelfKeys.js. That happens when the product is written
// (product, import, bulk and vendor-edit routes) and again when an admin
// approves it, so a listing carries its shelf from the moment it can be sold.
//
// Nothing here needs an operator. This is the safety net for the rows that
// bypass every route — a direct SQL insert or a one-off script — and it runs by
// itself: the facet read reports those stands
// (exhibition_catalog_facets.unshelved_vendors) and the catalogue repairs them
// after its response has been sent, so the next shop load has them placed.
// There is no endpoint to remember and no cron to install. A stand is attempted
// at most once a minute: facet counts are cached for 30 seconds, so without the
// cooldown a stale count would kick off the same repair on every request.
import { createClient } from './supabaseServer'
import { refreshVendorShelfKeys } from './exhibitionShelfKeys'
import { invalidateShopCache } from './exhibitionShopCache'

const COOLDOWN_MS = 60_000
const MAX_VENDORS = 25
const MAX_KEYS = 500

const recent = new Map()

function due(ids, now) {
  return ids.filter((id) => now - (recent.get(id) || 0) > COOLDOWN_MS).slice(0, MAX_VENDORS)
}

/**
 * Recompute the shelves of the given stands. Never throws; returns how many
 * stands were actually rewritten. Call it from `after()` so the member's
 * response is not held up by it.
 */
export async function repairUnshelvedVendors(vendorIds) {
  const ids = [...new Set((Array.isArray(vendorIds) ? vendorIds : []).map((n) => Math.trunc(Number(n))).filter((n) => n > 0))]
  if (!ids.length) return { repaired: 0 }

  const now = Date.now()
  const todo = due(ids, now)
  if (!todo.length) return { repaired: 0 }
  for (const id of todo) recent.set(id, now)
  if (recent.size > MAX_KEYS) {
    for (const [id, at] of recent) if (now - at > COOLDOWN_MS) recent.delete(id)
  }

  const supabase = createClient()
  let repaired = 0
  for (const id of todo) {
    try {
      await refreshVendorShelfKeys(supabase, id)
      repaired++
    } catch (e) {
      // Loud on purpose: a stand that cannot be repaired leaves products on no
      // shelf, and a silent failure hid that until someone looked at the pills.
      console.warn(`[shelf-repair] stand ${id} could not be repaired:`, e?.message || e)
    }
  }
  // The shelf counts were read before these writes, so the cached facets are
  // now wrong. Drop them and the next request recounts.
  if (repaired) {
    console.warn(`[shelf-repair] placed products for ${repaired} stand(s)`)
    invalidateShopCache()
  }
  return { repaired }
}
