// lib/notify.js
// One written notification, for whichever desk has to act on it.
//
// Every order endpoint that changes a state calls this once, with a
// dedupeKey describing the event ("order:EXH012:approved:vendor:14"). Two
// calls for the same event are a no-op, so the endpoints stay idempotent and
// a retried request cannot double-toast anyone.
//
// Nothing here throws into the caller: a notification is a courtesy, and a
// failed insert must never roll back or fail the order it describes.
export async function notify(
  supabase,
  { audience, audienceId = '', kind = '', title, body = '', href = '', dedupeKey }
) {
  if (!supabase || !audience || !title || !dedupeKey) return false
  try {
    const { error } = await supabase.from('notifications').upsert(
      {
        audience,
        audience_id: String(audienceId || ''),
        kind,
        title,
        body,
        href,
        dedupe_key: dedupeKey,
      },
      { onConflict: 'dedupe_key', ignoreDuplicates: true }
    )
    if (error) {
      console.error('notify failed:', error.message, dedupeKey)
      return false
    }
    return true
  } catch (e) {
    console.error('notify threw:', e?.message || e)
    return false
  }
}

// The vendor ids behind a set of exhibition order ids — an order can be
// assembled from several stands, and each of them needs its own copy of the
// notification (a stand cannot read another stand's inbox).
export async function vendorsForOrders(supabase, orderIds) {
  const ids = (orderIds || []).map((n) => Number(n)).filter((n) => Number.isFinite(n) && n > 0)
  if (!ids.length) return new Map()
  const { data, error } = await supabase
    .from('exhibition_order_lines')
    .select('order_id, vendor_id')
    .in('order_id', ids)
  if (error) {
    console.error('vendorsForOrders failed:', error.message)
    return new Map()
  }
  const byOrder = new Map()
  for (const row of data || []) {
    const orderId = Number(row.order_id)
    const vendorId = Number(row.vendor_id)
    if (!Number.isFinite(orderId) || !Number.isFinite(vendorId)) continue
    if (!byOrder.has(orderId)) byOrder.set(orderId, new Set())
    byOrder.get(orderId).add(vendorId)
  }
  return byOrder
}
