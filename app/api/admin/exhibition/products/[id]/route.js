// app/api/admin/exhibition/products/[id]/route.js
// PATCH — update a product (price, qty, status, category…)
// DELETE — remove a product (blocked when on an order — archive instead)
import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabaseServer'
import { validateSession, sanitizeString } from '@/lib/validation'
import { notifyStandFollowers } from '@/lib/notifyStandFollowers'
import { cleanProductImages } from '@/lib/exhibitionProductImages'
import { refreshVendorShelfKeys } from '@/lib/exhibitionShelfKeys'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function PATCH(request, { params }) {
  const session = await validateSession(request, 'admin')
  if (!session.valid) return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 })

  try {
    const id = Math.trunc(Number(params?.id || 0))
    if (!Number.isFinite(id) || id <= 0) return NextResponse.json({ ok: false, error: 'Invalid product' }, { status: 400 })

    const body = await request.json().catch(() => ({}))
    const supabase = createClient()

    // ── Vendor approval ──────────────────────────────────────────────
    // approve: publish the product (and apply any pending price change).
    // reject:  clear the request; a live product keeps its approved price.
    // requeue: a rejected product returns to awaiting approval.
    const approvalAction = String(body.approval_action || '').toLowerCase()
    if (approvalAction) {
      const { data: row } = await supabase
        .from('exhibition_products')
        .select('id, name, status, approval_status, vendor_id, cycle_id, vendor_price, pending_vendor_price, discount_pct, pending_discount_pct')
        .eq('id', id)
        .maybeSingle()
      if (!row) return NextResponse.json({ ok: false, error: 'Product not found' }, { status: 404 })

      if (approvalAction === 'approve') {
        const applied = {}
        if (row.pending_vendor_price != null) applied.vendor_price = Math.max(0, Math.trunc(Number(row.pending_vendor_price)))
        if (row.pending_discount_pct != null) {
          applied.discount_pct = Math.min(90, Math.max(0, Math.trunc(Number(row.pending_discount_pct))))
        }
        const { error } = await supabase
          .from('exhibition_products')
          .update({
            ...applied,
            status: 'active',
            approval_status: 'approved',
            approval_note: '',
            approval_reviewed_at: new Date().toISOString(),
            pending_vendor_price: null,
            pending_discount_pct: null,
            approval_requested_at: null,
          })
          .eq('id', id)
        if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 })

        // This listing can be sold from now on, so it must carry its shelf
        // before the next shop read — the same write the product and import
        // routes do. A product approved into the market used to wait for the
        // shop to notice it was missing one.
        try {
          await refreshVendorShelfKeys(supabase, row.vendor_id)
        } catch (e) {
          console.warn('[approval] shelf refresh failed for stand', row.vendor_id, e?.message || e)
        }

        if (Object.keys(applied).length) {
          await supabase.from('exhibition_price_history').insert({
            product_id: id,
            cycle_id: row.cycle_id || null,
            vendor_id: row.vendor_id || null,
            old_vendor_price: Number(row.vendor_price || 0),
            new_vendor_price: applied.vendor_price !== undefined ? Number(applied.vendor_price) : Number(row.vendor_price || 0),
            changed_by: 'admin',
            changed_by_label: 'Admin approval',
            note: applied.discount_pct !== undefined
              ? `Pending discount applied on approval (${applied.discount_pct}% off)`
              : 'Pending price applied on approval',
          })
        }

        // First publish only: members following this stand hear about a new
        // product, but an approved price change is not a new product.
        if (row.status !== 'active') {
          await notifyStandFollowers(supabase, {
            vendorId: row.vendor_id,
            productId: id,
            productName: row.name,
          })
        }

        return NextResponse.json({ ok: true, approved: true })
      }

      // unapprove: an approval given in error goes back to the queue. The shop
      // only lists products that are both active and approved, so clearing the
      // approval takes it off the shelf without touching its shelf status;
      // existing order lines keep the price they were sold at.
      if (approvalAction === 'unapprove') {
        if (row.approval_status !== 'approved') {
          return NextResponse.json({ ok: false, error: 'This product is not approved.' }, { status: 409 })
        }
        const now = new Date().toISOString()
        const { error } = await supabase
          .from('exhibition_products')
          .update({
            approval_status: 'pending',
            approval_note: '',
            approval_reviewed_at: now,
            approval_requested_at: now,
          })
          .eq('id', id)
        if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 })
        return NextResponse.json({ ok: true, unapproved: true })
      }

      if (approvalAction === 'reject') {
        const { error } = await supabase
          .from('exhibition_products')
          .update({
            approval_status: 'rejected',
            approval_note: String(body.approval_note || '').trim().slice(0, 300),
            approval_reviewed_at: new Date().toISOString(),
            pending_vendor_price: null,
            pending_discount_pct: null,
            approval_requested_at: null,
          })
          .eq('id', id)
        if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 })
        return NextResponse.json({ ok: true, rejected: true })
      }

      // requeue: a rejected product goes back to awaiting approval, so a
      // rejection made in error — or one the vendor has since fixed — can be
      // approved without deleting the product and making them upload it again.
      // The waiting clock starts over, or the queue would report it as old work.
      if (approvalAction === 'requeue') {
        if (row.approval_status !== 'rejected') {
          return NextResponse.json(
            { ok: false, error: 'Only a rejected product can be returned to the approval queue.' },
            { status: 409 }
          )
        }
        const now = new Date().toISOString()
        const { error } = await supabase
          .from('exhibition_products')
          .update({
            approval_status: 'pending',
            approval_note: '',
            approval_reviewed_at: now,
            approval_requested_at: now,
          })
          .eq('id', id)
        if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 })
        return NextResponse.json({ ok: true, requeued: true })
      }

      return NextResponse.json(
        { ok: false, error: 'approval_action must be approve, unapprove, requeue or reject' },
        { status: 400 }
      )
    }

    const updates = {}

    if (body.name !== undefined) {
      const name = sanitizeString(body.name || '', { maxLength: 255, encodeHtml: false })
      if (!name) return NextResponse.json({ ok: false, error: 'Product name cannot be empty' }, { status: 400 })
      updates.name = name
    }
    if (body.unit !== undefined) updates.unit = sanitizeString(body.unit || 'each', { maxLength: 30, encodeHtml: false })
    if (body.vendor_price !== undefined) {
      const price = Math.max(0, Math.trunc(Number(body.vendor_price)))
      if (price <= 0) return NextResponse.json({ ok: false, error: 'Price must be greater than zero' }, { status: 400 })
      updates.vendor_price = price
    }
    if (body.discount_pct !== undefined && body.discount_pct !== null && body.discount_pct !== '') {
      const pct = Math.trunc(Number(body.discount_pct))
      if (!Number.isFinite(pct) || pct < 0 || pct > 90) {
        return NextResponse.json({ ok: false, error: 'Discount must be between 0 and 90%' }, { status: 400 })
      }
      updates.discount_pct = pct
    }
    if (body.qty !== undefined) updates.qty = body.qty === '' || body.qty === null ? null : Math.max(0, Math.trunc(Number(body.qty)))
    if (body.category_id !== undefined) updates.category_id = body.category_id ? Math.trunc(Number(body.category_id)) : null
    // The database trigger owns the cover/list relationship. These writes only
    // record what the desk chose: the list, and the first entry as image_url so
    // a database without image_urls still keeps a cover.
    if (body.image_urls !== undefined) {
      const images = cleanProductImages(
        (Array.isArray(body.image_urls) ? body.image_urls : []).map((url) =>
          sanitizeString(url || '', { maxLength: 500, encodeHtml: false })
        )
      )
      updates.image_urls = images
      updates.image_url = images[0] || ''
    } else if (body.image_url !== undefined) {
      // A cover-only edit (an older client). The trigger promotes it to the
      // front of the photo list; on a database without that column it is
      // simply the product's only photo.
      updates.image_url = sanitizeString(body.image_url || '', { maxLength: 500, encodeHtml: false })
    }
    if (body.description !== undefined) updates.description = sanitizeString(body.description || '', { maxLength: 2000, encodeHtml: false })
    if (body.status !== undefined && ['draft', 'active', 'archived'].includes(body.status)) updates.status = body.status

    if (!Object.keys(updates).length) return NextResponse.json({ ok: false, error: 'Nothing to update' }, { status: 400 })

    const RETURN_COLS =
      'id, cycle_id, vendor_id, branch_id, category_id, name, description, sku, unit, vendor_price, discount_pct, qty, image_url, status, created_at'
    let saved = await supabase
      .from('exhibition_products')
      .update(updates)
      .eq('id', id)
      .select(RETURN_COLS)
      .single()
    if (saved.error && /image_urls/i.test(String(saved.error.message || ''))) {
      const { image_urls, ...legacyUpdates } = updates
      saved = await supabase
        .from('exhibition_products')
        .update(legacyUpdates)
        .eq('id', id)
        .select(RETURN_COLS)
        .single()
    }
    const { data, error } = saved
    if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 })

    // A renamed or reactivated listing belongs on a shelf like any other; the
    // shelf is derived from the words and the stand's stock, not fixed at
    // creation.
    if (updates.name !== undefined || updates.status !== undefined) {
      try {
        await refreshVendorShelfKeys(supabase, data.vendor_id)
      } catch (e) {
        console.warn('[admin-product] shelf refresh failed for stand', data.vendor_id, e?.message || e)
      }
    }

    return NextResponse.json({
      ok: true,
      product: {
        ...data,
        final_price: Number(data.vendor_price || 0),
        member_price: Math.round((Number(data.vendor_price || 0) * (100 - Number(data.discount_pct || 0))) / 100),
      },
    })
  } catch (e) {
    return NextResponse.json({ ok: false, error: e.message || 'Failed to update product' }, { status: 500 })
  }
}

export async function DELETE(request, { params }) {
  const session = await validateSession(request, 'admin')
  if (!session.valid) return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 })

  try {
    const id = Math.trunc(Number(params?.id || 0))
    if (!Number.isFinite(id) || id <= 0) return NextResponse.json({ ok: false, error: 'Invalid product' }, { status: 400 })

    const supabase = createClient()
    const { data: product } = await supabase.from('exhibition_products').select('id, name').eq('id', id).maybeSingle()
    if (!product) return NextResponse.json({ ok: false, error: 'Product not found' }, { status: 404 })

    const { data: lines } = await supabase.from('exhibition_order_lines').select('id').eq('product_id', id).limit(1)
    if (lines?.length) {
      return NextResponse.json(
        { ok: false, error: `"${product.name}" is on an order and can't be deleted. Archive it instead.` },
        { status: 409 }
      )
    }

    const { error } = await supabase.from('exhibition_products').delete().eq('id', id)
    if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 })
    return NextResponse.json({ ok: true })
  } catch (e) {
    return NextResponse.json({ ok: false, error: e.message || 'Failed to delete product' }, { status: 500 })
  }
}
