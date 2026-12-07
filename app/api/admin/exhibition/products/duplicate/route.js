// app/api/admin/exhibition/products/duplicate/route.js
// Copy a stand's listings onto another stand — typically an Abuja vendor who is
// also trading at the Lagos exhibition, so the same catalogue does not have to
// be imported (and photographed) twice.
//
//   POST { ids: [...], cycle_id, vendor_id, copy_images?: boolean }
//
// Each copy is a new product row: its own id, its own SKU for the target stand,
// its own quantity and price. Nothing points back at the original, so editing or
// archiving one never touches the other. Photos are the one thing shared: the
// image files already sit in storage, so the copy reuses their URLs instead of
// uploading the same picture again.
//
// Running the same copy twice is safe: a product whose name is already on the
// target stand is skipped, never added a second time.
import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabaseServer'
import { validateSession } from '@/lib/validation'
import { reserveSkus } from '@/lib/skuFormat'
import { cleanProductImages, productImages } from '@/lib/exhibitionProductImages'
import { refreshVendorShelfKeysQuietly } from '@/lib/exhibitionShelfKeys'
import { ensureShelfCategories } from '@/lib/exhibitionShelfCategories'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// At most this many products per request; the page sends a long filter in
// batches so one copy action never turns into one unwieldy INSERT.
const MAX_PER_CALL = 200
const INSERT_CHUNK = 100

const normName = (value) => String(value || '').trim().toLowerCase().replace(/\s+/g, ' ')

// description, discount_pct and image_urls each arrive with their own
// migration. Detect once which ones this database has, instead of failing the
// whole copy over a column the deploy is ahead of.
async function detectColumns(supabase) {
  const attempts = ['description, discount_pct, image_urls', 'description, discount_pct', 'image_urls', '']
  for (const cols of attempts) {
    const { error } = await supabase
      .from('exhibition_products')
      .select(cols ? `id, ${cols}` : 'id')
      .limit(1)
    if (!error) {
      return {
        description: cols.includes('description'),
        discount_pct: cols.includes('discount_pct'),
        image_urls: cols.includes('image_urls'),
      }
    }
  }
  return { description: false, discount_pct: false, image_urls: false }
}

export async function POST(request) {
  const session = await validateSession(request, 'admin')
  if (!session.valid) return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 })

  try {
    const body = await request.json().catch(() => ({}))
    const ids = [...new Set((Array.isArray(body.ids) ? body.ids : [body.ids])
      .map((v) => Math.trunc(Number(v)))
      .filter((n) => Number.isFinite(n) && n > 0))]
    if (!ids.length) return NextResponse.json({ ok: false, error: 'No products selected' }, { status: 400 })
    if (ids.length > MAX_PER_CALL) {
      return NextResponse.json({ ok: false, error: `Copy at most ${MAX_PER_CALL} products at a time` }, { status: 400 })
    }

    const cycleId = Math.trunc(Number(body.cycle_id || 0))
    const vendorId = Math.trunc(Number(body.vendor_id || 0))
    if (!Number.isFinite(cycleId) || cycleId <= 0) {
      return NextResponse.json({ ok: false, error: 'Choose the season to copy into' }, { status: 400 })
    }
    if (!Number.isFinite(vendorId) || vendorId <= 0) {
      return NextResponse.json({ ok: false, error: 'Choose the stand to copy onto' }, { status: 400 })
    }
    const copyImages = body.copy_images !== false

    const supabase = createClient()
    const { data: target, error: targetError } = await supabase
      .from('exhibition_vendors')
      .select('id, name, code, cycle_id, branch_id')
      .eq('id', vendorId)
      .maybeSingle()
    if (targetError) return NextResponse.json({ ok: false, error: targetError.message }, { status: 500 })
    if (!target) return NextResponse.json({ ok: false, error: 'Vendor not found' }, { status: 404 })
    // The stand carries its own season and branch; a cycle that disagrees with
    // the stand's own record would write products the shop never lists.
    if (Number(target.cycle_id) !== cycleId) {
      return NextResponse.json({ ok: false, error: 'That stand is not in the selected season' }, { status: 400 })
    }
    const branchId = Math.trunc(Number(target.branch_id || 0))
    if (!Number.isFinite(branchId) || branchId <= 0) {
      return NextResponse.json({ ok: false, error: 'That stand has no location on record' }, { status: 400 })
    }

    const cols = await detectColumns(supabase)
    const sourceCols = [
      'id, cycle_id, vendor_id, branch_id, category_id, name, unit, vendor_price, qty, image_url, status',
      cols.description ? 'description' : null,
      cols.discount_pct ? 'discount_pct' : null,
      cols.image_urls ? 'image_urls' : null,
    ].filter(Boolean).join(', ')

    const sources = []
    for (let i = 0; i < ids.length; i += 100) {
      const { data, error } = await supabase
        .from('exhibition_products')
        .select(sourceCols)
        .in('id', ids.slice(i, i + 100))
      if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 })
      sources.push(...(data || []))
    }
    if (!sources.length) return NextResponse.json({ ok: false, error: 'Those products no longer exist' }, { status: 404 })

    // What the target stand already sells, so the same copy run twice cannot
    // double a catalogue, and so SKUs continue from its own numbering.
    const existingNames = new Set()
    const existingSkus = []
    for (let from = 0; ; from += 1000) {
      const { data, error } = await supabase
        .from('exhibition_products')
        .select('id, name, sku')
        .eq('cycle_id', cycleId)
        .eq('vendor_id', vendorId)
        .order('id')
        .range(from, from + 999)
      if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 })
      for (const row of data || []) {
        existingNames.add(normName(row.name))
        existingSkus.push(row.sku)
      }
      if ((data || []).length < 1000) break
    }

    // Shelves belong to a season, so a source category id means nothing in the
    // target season. Carry the shelf across by name; if the target season has
    // no shelf of that name the product is filed by its own words later.
    const categoryNames = new Map()
    const sourceCategoryIds = [...new Set(sources.map((p) => Number(p.category_id)).filter((n) => n > 0))]
    if (sourceCategoryIds.length) {
      const { data: cats } = await supabase
        .from('exhibition_categories')
        .select('id, name')
        .in('id', sourceCategoryIds)
      for (const c of cats || []) categoryNames.set(Number(c.id), c.name)
    }
    let targetCategoryByName = new Map()
    try {
      const shelves = await ensureShelfCategories(supabase, cycleId)
      targetCategoryByName = new Map(shelves.map((c) => [normName(c.name), c.id]))
    } catch (e) {
      console.warn('[products-duplicate] could not read the target season shelves:', e?.message || e)
    }

    const skipped = []
    const pending = []
    for (const p of sources) {
      const name = String(p.name || '').trim()
      if (!name) {
        skipped.push({ name: 'Untitled product', reason: 'No name' })
        continue
      }
      // Archiving is a decision about the original listing; copying it would
      // put a product on the new stand the vendor had already taken off.
      if (p.status === 'archived') {
        skipped.push({ name, reason: 'Archived — restore the original first' })
        continue
      }
      const key = normName(name)
      if (existingNames.has(key)) {
        skipped.push({ name, reason: 'Already on this stand' })
        continue
      }
      existingNames.add(key)
      pending.push(p)
    }

    if (!pending.length) {
      return NextResponse.json({ ok: true, created: 0, skipped, failed: [] })
    }

    const skus = reserveSkus({
      vendorCode: target.code,
      names: pending.map((p) => p.name),
      existingSkus,
    })

    const now = new Date().toISOString()
    const rows = pending.map((p, index) => {
      const images = copyImages
        ? cleanProductImages(
            productImages(p).map((url) => String(url || '').slice(0, 500))
          )
        : []
      const sourceShelf = categoryNames.get(Number(p.category_id))
      const row = {
        cycle_id: cycleId,
        vendor_id: vendorId,
        branch_id: branchId,
        category_id: sourceShelf ? targetCategoryByName.get(normName(sourceShelf)) || null : null,
        name: String(p.name || '').trim(),
        sku: skus[index],
        unit: String(p.unit || 'each').slice(0, 30),
        vendor_price: Math.max(0, Math.trunc(Number(p.vendor_price || 0))),
        qty: p.qty === null || p.qty === undefined ? null : Math.max(0, Math.trunc(Number(p.qty))),
        image_url: images[0] || '',
        // Copied listings are the admin's own work, exactly like a product the
        // desk creates here, so they go live on the new stand straight away.
        status: 'active',
        approval_status: 'approved',
        approval_reviewed_at: now,
      }
      if (cols.description) row.description = String(p.description || '').slice(0, 2000)
      if (cols.discount_pct) {
        row.discount_pct = Math.min(90, Math.max(0, Math.trunc(Number(p.discount_pct || 0))))
      }
      if (cols.image_urls) row.image_urls = images
      return row
    })

    // Insert in chunks; a chunk that fails (a SKU taken by a parallel copy, a
    // row the database refuses) is retried one row at a time so one bad row
    // cannot lose the other 99.
    let created = 0
    const failed = []
    for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
      const chunk = rows.slice(i, i + INSERT_CHUNK)
      const { error } = await supabase.from('exhibition_products').insert(chunk)
      if (!error) {
        created += chunk.length
        continue
      }
      for (const row of chunk) {
        const one = await supabase.from('exhibition_products').insert(row)
        if (one.error) failed.push({ name: row.name, error: one.error.message })
        else created += 1
      }
    }

    // Shelves are recomputed for the whole stand, so this runs once per copy
    // run — on the final batch — rather than after every 200 rows. A full
    // catalogue would otherwise rewrite the same thousands of rows on each
    // batch, competing with the shop while the exhibition is trading. `final`
    // is absent on a single-request copy, which then refreshes as before.
    if (created > 0 && body.final !== false) {
      // Put the copies on their shelves now, the same way a single create does.
      await refreshVendorShelfKeysQuietly(supabase, vendorId, {
        id: null,
        name: pending[0]?.name || '',
        description: pending[0]?.description || '',
        category_name: categoryNames.get(Number(pending[0]?.category_id)) || '',
      })
    }

    return NextResponse.json({ ok: true, created, skipped, failed })
  } catch (e) {
    return NextResponse.json({ ok: false, error: e.message || 'Failed to copy products' }, { status: 500 })
  }
}
