// app/api/vendor/exhibition/products/stock-out/route.js
//   GET /api/vendor/exhibition/products/stock-out
// The popup's question: "what have I sold out of, and nobody has told me yet?"
//
// It answers from the stand's own unread stock-out notifications, then keeps
// only products that are still at zero — a vendor who restocked from the
// products page (which marks those notifications read) should not be nagged by
// a popup for an item that is back on the shelf.
//
// Read-only: the alerts themselves are written when the order that empties the
// shelf is placed, in lib/stockOutAlerts.js. The items that were already sold
// out before that shipped were sent their alerts in one backfill, so a GET has
// no business writing rows.
import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabaseServer'
import { getVendorContext } from '../../../_session'
import { STOCK_OUT_KIND, productIdFromHref } from '@/lib/stockOutAlerts'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET(req) {
  try {
    const ctx = await getVendorContext(req)
    if (!ctx) return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 })
    const supabase = createClient()

    const { data: alerts, error: alertErr } = await supabase
      .from('notifications')
      .select('id, href, created_at')
      .eq('audience', 'vendor')
      .eq('audience_id', String(ctx.vendor_id))
      .eq('kind', STOCK_OUT_KIND)
      .is('read_at', null)
      .order('id', { ascending: false })
      .limit(200)
    if (alertErr) return NextResponse.json({ ok: false, error: alertErr.message }, { status: 500 })

    // Which notification covers which product, so the popup can mark exactly
    // those read once the vendor has dealt with them.
    const alertIds = new Map()
    for (const a of alerts || []) {
      const productId = productIdFromHref(a.href)
      if (!productId) continue
      if (!alertIds.has(productId)) alertIds.set(productId, [])
      alertIds.get(productId).push(Number(a.id))
    }
    const productIds = [...alertIds.keys()]
    if (!productIds.length) return NextResponse.json({ ok: true, products: [] })

    const { data: products, error: prodErr } = await supabase
      .from('exhibition_products')
      .select('id, name, sku, unit, qty, status')
      .eq('vendor_id', ctx.vendor_id)
      .in('id', productIds)
      .eq('qty', 0)
      .eq('status', 'active')
    if (prodErr) return NextResponse.json({ ok: false, error: prodErr.message }, { status: 500 })

    return NextResponse.json({
      ok: true,
      products: (products || []).map((p) => ({
        id: Number(p.id),
        name: p.name || '',
        sku: p.sku || '',
        unit: p.unit || 'each',
        qty: Number(p.qty || 0),
        alert_ids: alertIds.get(Number(p.id)) || [],
      })),
    })
  } catch (e) {
    return NextResponse.json({ ok: false, error: e.message || 'Failed to load sold-out products' }, { status: 500 })
  }
}
