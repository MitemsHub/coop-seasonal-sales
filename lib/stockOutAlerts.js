// lib/stockOutAlerts.js
// When a stand runs out of something.
//
// exhibition_products.qty is a real stock count (NULL = unlimited), and
// checkout decrements it inside create_exhibition_order_atomic. A product at
// zero can no longer be ordered, but until now nobody told the vendor — the
// item simply vanished from the shop. The order that takes the last unit now
// writes an inbox notification for that stand, and the vendor portal reads the
// same rows to open its "sold out — add more quantity" popup.
//
// The href carries the product id, so the popup does not need a schema change
// to find out what was sold out: `stockOutHref` writes it and
// `productIdFromHref` reads it back. Both sides import from here so the format
// cannot drift.
import { notify } from './notify'

export const STOCK_OUT_KIND = 'stock-out'

export function stockOutHref(productId) {
  return `/vendor/products?restock=${Number(productId)}`
}

export function productIdFromHref(href) {
  const m = /[?&]restock=(\d+)/.exec(String(href || ''))
  return m ? Number(m[1]) : null
}

// The numeric id behind an order number — checkout only carries the printed
// order number, while the lines are keyed by id.
async function orderIdOf(supabase, { orderId, orderNumber }) {
  const numeric = Number(orderId)
  if (Number.isFinite(numeric) && numeric > 0) return numeric
  const label = String(orderNumber || '').trim()
  if (!label) return null
  const { data } = await supabase
    .from('exhibition_orders')
    .select('id')
    .eq('order_id', label)
    .maybeSingle()
  const id = Number(data?.id)
  return Number.isFinite(id) && id > 0 ? id : null
}

// Everything this order just emptied. A product only reaches zero by being
// sold, so its line is the proof it happened now; the dedupe key includes the
// order number, which lets the same item sell out again in a later order and
// still produce a fresh alert.
export async function notifySoldOutForOrder(supabase, { orderId = null, orderNumber = '' } = {}) {
  try {
    const numericOrderId = await orderIdOf(supabase, { orderId, orderNumber })
    if (!numericOrderId) return 0

    const { data: lines, error: lineErr } = await supabase
      .from('exhibition_order_lines')
      .select('product_id')
      .eq('order_id', numericOrderId)
    if (lineErr) {
      console.error('stock-out lines failed:', lineErr.message)
      return 0
    }

    const productIds = [...new Set((lines || []).map((l) => Number(l.product_id)))]
      .filter((n) => Number.isFinite(n) && n > 0)
    if (!productIds.length) return 0

    const { data: products, error: prodErr } = await supabase
      .from('exhibition_products')
      .select('id, name, sku, vendor_id, qty, status')
      .in('id', productIds)
      .eq('qty', 0)
      .neq('status', 'archived')
    if (prodErr) {
      console.error('stock-out products failed:', prodErr.message)
      return 0
    }

    const label = String(orderNumber || `#${numericOrderId}`).trim()
    let sent = 0
    for (const p of products || []) {
      const vendorId = Number(p.vendor_id)
      if (!Number.isFinite(vendorId) || vendorId <= 0) continue
      const name = String(p.name || 'A product')
      const ok = await notify(supabase, {
        audience: 'vendor',
        audienceId: String(vendorId),
        kind: STOCK_OUT_KIND,
        title: `${name} is sold out`,
        body: `Order ${label} took the last of it. Add more quantity if you still have stock.`,
        href: stockOutHref(p.id),
        dedupeKey: `stockout:${p.id}:order:${label}`,
      })
      if (ok) sent++
    }
    return sent
  } catch (e) {
    // A courtesy alert must never fail the order it describes.
    console.error('notifySoldOutForOrder threw:', e?.message || e)
    return 0
  }
}
