// app/api/admin/exhibition/products/import/route.js
// Admin batch upload of products for one vendor: the admin picks the season and
// the stand, drops in the list, and every row gets a generated SKU. The vendor
// edits details/photos afterwards from their own portal.
import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabaseServer'
import { validateSession } from '@/lib/validation'
import { reserveSkus } from '@/lib/skuFormat'
import { parseNumber } from '@/lib/csvParse'
import { refreshVendorShelfKeysQuietly } from '@/lib/exhibitionShelfKeys'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const MAX_ROWS = 500

function toQty(value) {
  if (value === '' || value === null || value === undefined) return null
  const n = Math.trunc(parseNumber(value) ?? NaN)
  return Number.isFinite(n) && n >= 0 ? n : null
}

export async function POST(request) {
  const session = await validateSession(request, 'admin')
  if (!session.valid) return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 })

  try {
    const body = await request.json().catch(() => ({}))
    const cycleId = Math.trunc(Number(body?.cycle_id || 0))
    const vendorId = Math.trunc(Number(body?.vendor_id || 0))
    if (!Number.isFinite(cycleId) || cycleId <= 0) return NextResponse.json({ ok: false, error: 'Cycle is required' }, { status: 400 })
    if (!Number.isFinite(vendorId) || vendorId <= 0) return NextResponse.json({ ok: false, error: 'Vendor is required' }, { status: 400 })

    const rawRows = Array.isArray(body?.rows) ? body.rows : []
    const status = body?.status === 'draft' ? 'draft' : 'active'
    if (!rawRows.length) return NextResponse.json({ ok: false, error: 'No rows to import' }, { status: 400 })
    if (rawRows.length > MAX_ROWS) {
      return NextResponse.json({ ok: false, error: `Import at most ${MAX_ROWS} products at a time` }, { status: 400 })
    }

    const supabase = createClient()
    const { data: vendor, error: vendorError } = await supabase
      .from('exhibition_vendors')
      .select('id, code, branch_id')
      .eq('id', vendorId)
      .maybeSingle()
    if (vendorError) return NextResponse.json({ ok: false, error: vendorError.message }, { status: 500 })
    if (!vendor) return NextResponse.json({ ok: false, error: 'Vendor not found' }, { status: 404 })

    const failed = []
    const clean = []
    rawRows.forEach((row, index) => {
      const line = index + 1
      const name = String(row?.name || '').trim()
      if (!name) {
        failed.push({ row: line, error: 'Product name is missing' })
        return
      }
      const price = Math.trunc(parseNumber(row?.price ?? row?.vendor_price) ?? 0)
      if (!Number.isFinite(price) || price <= 0) {
        failed.push({ row: line, error: `"${name}" needs a price greater than zero` })
        return
      }
      const discountRaw = row?.discount_pct ?? row?.discount ?? row?.['discount %'] ?? row?.['discount percent']
      const discount =
        discountRaw === '' || discountRaw === null || discountRaw === undefined
          ? 0
          : Math.trunc(parseNumber(discountRaw) ?? NaN)
      if (!Number.isFinite(discount) || discount < 0 || discount > 90) {
        failed.push({ row: line, error: `"${name}" discount must be between 0 and 90%` })
        return
      }
      clean.push({
        name: name.slice(0, 255),
        description: String(row?.description || '').trim().slice(0, 2000),
        vendor_price: price,
        discount_pct: discount,
        unit: String(row?.unit || 'each').trim().slice(0, 30) || 'each',
        qty: toQty(row?.qty),
      })
    })

    if (!clean.length) return NextResponse.json({ ok: true, created: [], failed })

    // Every existing SKU, paged past the 1,000-row cap, so the generated
    // sequences continue correctly on a large catalogue.
    const existing = []
    let skuError = null
    for (let from = 0; ; from += 1000) {
      const res = await supabase
        .from('exhibition_products')
        .select('sku')
        .eq('cycle_id', cycleId)
        .eq('vendor_id', vendorId)
        .order('id')
        .range(from, from + 999)
      if (res.error) {
        skuError = res.error
        break
      }
      existing.push(...(res.data || []))
      if ((res.data || []).length < 1000) break
    }
    if (skuError) return NextResponse.json({ ok: false, error: skuError.message }, { status: 500 })

    const skus = reserveSkus({
      vendorCode: vendor.code,
      names: clean.map((r) => r.name),
      existingSkus: existing.map((r) => r.sku),
    })

    const payload = clean.map((row, index) => ({
      cycle_id: cycleId,
      vendor_id: vendorId,
      branch_id: vendor.branch_id,
      name: row.name,
      description: row.description,
      sku: skus[index],
      unit: row.unit,
      vendor_price: row.vendor_price,
      discount_pct: row.discount_pct,
      qty: row.qty,
      status,
      approval_status: 'approved',
      approval_reviewed_at: new Date().toISOString(),
    }))

    const vendorIds = [...new Set(payload.map((r) => r.vendor_id).filter(Boolean))]
    const refreshShelves = async () => {
      for (const id of vendorIds) await refreshVendorShelfKeysQuietly(supabase, id)
    }

    const { data, error } = await supabase.from('exhibition_products').insert(payload).select('id, name, sku')
    if (!error) {
      await refreshShelves()
      return NextResponse.json({ ok: true, created: data || [], failed })
    }

    const created = []
    for (let i = 0; i < payload.length; i += 1) {
      const { data: one, error: rowError } = await supabase
        .from('exhibition_products')
        .insert(payload[i])
        .select('id, name, sku')
        .single()
      if (rowError) failed.push({ row: i + 1, error: rowError.message })
      else created.push(one)
    }
    if (created.length) await refreshShelves()
    return NextResponse.json({ ok: true, created, failed })
  } catch (e) {
    return NextResponse.json({ ok: false, error: e.message || 'Failed to import products' }, { status: 500 })
  }
}
