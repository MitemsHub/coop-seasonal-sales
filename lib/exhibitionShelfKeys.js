// lib/exhibitionShelfKeys.js
// The shop's shelf logic (lib/exhibitionShelf.js) reads a vendor's whole
// product set in JavaScript, so it cannot run inside a SQL filter. Instead it
// runs here and the answer is stored on the product: `exhibition_products.
// shelf_key`. The catalogue then filters, sorts and pages by that column.
//
// Two entry points:
//   refreshCycleShelfKeys  — a whole season (the backfill, and a repair after
//                            a bulk import)
//   refreshVendorShelfKeys — one stand, called when a product is created or
//                            edited so the new item lands on the right shelf
//                            without waiting for a whole-season pass
import { categorizeShelf, vendorShelfKeys, suggestShelfKey } from './exhibitionShelf'

const PAGE = 1000
const UPDATE_CHUNK = 200

const PRODUCT_COLS = 'id, vendor_id, name, description, category_id, categories:category_id(name)'
const VENDOR_COLS = 'id, name, category, about'

function withCategoryName(row) {
  return { ...row, category_name: row.categories?.name || '' }
}

async function loadAll(supabase, table, cols, applyFilters = (q) => q) {
  const page = (from) => applyFilters(supabase.from(table).select(cols, { count: 'exact' })).range(from, from + PAGE - 1)
  const first = await page(0)
  if (first.error) throw new Error(first.error.message)
  const rows = [...(first.data || [])]
  const pages = Math.ceil(Number(first.count || 0) / PAGE)
  if (pages > 1) {
    const rest = await Promise.all(Array.from({ length: pages - 1 }, (_, i) => page((i + 1) * PAGE)))
    const failed = rest.find((r) => r.error)
    if (failed) throw new Error(failed.error.message)
    for (const r of rest) rows.push(...(r.data || []))
  }
  return rows
}

// Writes shelf_key for every product it is given, grouped by shelf so this is
// ~50 small updates instead of one request per product.
async function writeShelfKeys(supabase, keyOf) {
  const byKey = new Map()
  for (const [id, key] of keyOf) {
    const shelf = key || 'other'
    if (!byKey.has(shelf)) byKey.set(shelf, [])
    byKey.get(shelf).push(id)
  }

  let updated = 0
  for (const [shelf, ids] of byKey) {
    for (let i = 0; i < ids.length; i += UPDATE_CHUNK) {
      const chunk = ids.slice(i, i + UPDATE_CHUNK)
      const { error } = await supabase.from('exhibition_products').update({ shelf_key: shelf }).in('id', chunk)
      if (error) throw new Error(`Could not store the ${shelf} shelf: ${error.message}`)
      updated += chunk.length
    }
  }
  return { updated, shelves: Object.fromEntries([...byKey].map(([k, v]) => [k, v.length])) }
}

/** Recompute and store shelf_key for every product in a season. */
export async function refreshCycleShelfKeys(supabase, cycleId) {
  const [vendors, raw] = await Promise.all([
    loadAll(supabase, 'exhibition_vendors', VENDOR_COLS, (q) => q.eq('cycle_id', cycleId)),
    loadAll(supabase, 'exhibition_products', PRODUCT_COLS, (q) => q.eq('cycle_id', cycleId)),
  ])
  const products = raw.map(withCategoryName)
  const { keyOf } = categorizeShelf(products, vendors)
  return { products: products.length, ...(await writeShelfKeys(supabase, keyOf)) }
}

/**
 * Recompute one stand's shelves. `hint` is the product being written, used when
 * the stand has no products yet (a first listing on a new stand).
 */
export async function refreshVendorShelfKeys(supabase, vendorId, hintProduct = null) {
  const id = Math.trunc(Number(vendorId))
  if (!(id > 0)) return { updated: 0, shelves: {} }

  const [vendorRes, raw] = await Promise.all([
    supabase.from('exhibition_vendors').select(VENDOR_COLS).eq('id', id).maybeSingle(),
    loadAll(supabase, 'exhibition_products', PRODUCT_COLS, (q) => q.eq('vendor_id', id)),
  ])
  const vendor = vendorRes.data || null
  let products = raw.map(withCategoryName)
  if (!products.length && hintProduct) {
    products = [{ ...hintProduct, vendor_id: id, category_name: hintProduct?.category_name || '' }]
  }
  if (!products.length) return { updated: 0, shelves: {} }

  const { keyOf } = categorizeShelf(products, vendor ? [vendor] : [])

  // A brand-new stand whose products carry no evidence of their own: fall back
  // to what the stand declared, then to the listing's own words.
  if (vendor) {
    const declared = vendorShelfKeys(vendor)
    if (declared.length) {
      for (const p of products) {
        if (!keyOf.has(p.id)) keyOf.set(p.id, declared[0])
      }
    } else {
      for (const p of products) {
        if (!keyOf.has(p.id)) {
          const guess = suggestShelfKey(p)
          if (guess) keyOf.set(p.id, guess)
        }
      }
    }
  }

  return writeShelfKeys(supabase, keyOf)
}

/**
 * Same, for the write routes: a shelf that cannot be stored must never fail a
 * product the stand just listed. The item simply has no shelf pill until the
 * next refresh.
 */
export async function refreshVendorShelfKeysQuietly(supabase, vendorId, hintProduct = null) {
  try {
    return await refreshVendorShelfKeys(supabase, vendorId, hintProduct)
  } catch (e) {
    console.warn('[shelves] refresh failed for stand', vendorId, e?.message || e)
    return null
  }
}
