'use client'

// app/components/StockOutDialog.jsx
// The vendor's "you have sold out" popup.
//
// The inbox notification is the record; this is the prompt that acts on it.
// It asks the sold-out endpoint which of the stand's items are at zero with an
// unread alert, then offers the one thing that fixes it — the new quantity, if
// they still have more. Dismissing marks those alerts read, so the popup comes
// back only when something else sells out.
import { useCallback, useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { AlertTriangle, PackageCheck } from 'lucide-react'
import Modal from './ui/Modal'
import Button from './ui/Button'
import Input from './ui/Input'
import Label from './ui/Label'
import Badge from './ui/Badge'

const POLL_MS = 60_000

export default function StockOutDialog() {
  const router = useRouter()
  const [items, setItems] = useState([])
  // Products the vendor has already waved away this session. Tracking them by
  // id (not by closing a boolean) keeps the popup shut across the next polls,
  // while a different item selling out still opens it again.
  const [dismissed, setDismissed] = useState(() => new Set())
  const [qty, setQty] = useState({})
  const [saving, setSaving] = useState({})
  const [errors, setErrors] = useState({})

  const load = useCallback(async () => {
    try {
      // The products page is already opening this item's editor when it was
      // reached from a sold-out link, so a second dialog on top of it would
      // only be in the way.
      if (new URLSearchParams(window.location.search).get('restock')) return
      const res = await fetch('/api/vendor/exhibition/products/stock-out', { cache: 'no-store' })
      if (!res.ok) return
      const json = await res.json().catch(() => null)
      if (!json?.ok) return
      setItems(json.products || [])
    } catch {
      // A popup must never break the portal it appears in.
    }
  }, [])

  useEffect(() => {
    load()
    const timer = setInterval(load, POLL_MS)
    const onVisible = () => {
      if (document.visibilityState === 'visible') load()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [load])

  const markRead = async (alertIds) => {
    const ids = (alertIds || []).map(Number).filter((n) => Number.isFinite(n) && n > 0)
    if (!ids.length) return
    try {
      await fetch('/api/notifications', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ audience: 'vendor', ids }),
      })
    } catch {
      // Best-effort: the notification staying unread is not worth an error here.
    }
  }

  const visible = items.filter((p) => !dismissed.has(p.id))

  const dismiss = async () => {
    setDismissed((prev) => {
      const next = new Set(prev)
      for (const p of visible) next.add(p.id)
      return next
    })
    await markRead(visible.flatMap((p) => p.alert_ids || []))
  }

  const restock = async (product) => {
    const raw = String(qty[product.id] ?? '').trim()
    const next = Math.trunc(Number(raw))
    if (!raw || !Number.isFinite(next) || next <= 0) {
      setErrors((prev) => ({ ...prev, [product.id]: 'Enter how many you now have — 1 or more.' }))
      return
    }
    setSaving((prev) => ({ ...prev, [product.id]: true }))
    setErrors((prev) => ({ ...prev, [product.id]: '' }))
    try {
      const res = await fetch(`/api/vendor/exhibition/products/${product.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ qty: next }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok || !json.ok) throw new Error(json.error || 'Failed to update the quantity')
      await markRead(product.alert_ids)
      setItems((prev) => prev.filter((p) => p.id !== product.id))
      setQty((prev) => {
        const nextMap = { ...prev }
        delete nextMap[product.id]
        return nextMap
      })
    } catch (e) {
      setErrors((prev) => ({ ...prev, [product.id]: e.message || 'Failed to update the quantity' }))
    } finally {
      setSaving((prev) => ({ ...prev, [product.id]: false }))
    }
  }

  if (!visible.length) return null

  return (
    <Modal
      open
      onClose={dismiss}
      title="You have sold out"
      description="Members have bought every unit of these items. If you still have more, set the new quantity and they go back on the shelf."
      size="lg"
      footer={
        <>
          <Button
            variant="ghost"
            onClick={async () => {
              await dismiss()
              router.push('/vendor/products')
            }}
          >
            Later
          </Button>
          <Button variant="brand" onClick={dismiss}>
            Done
          </Button>
        </>
      }
    >
      <ul className="space-y-3">
        {visible.map((product) => (
          <li key={product.id} className="rounded-xl border border-line p-3">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="break-words text-sm font-semibold text-fg">{product.name || 'Product'}</p>
                <p className="mt-0.5 text-chips text-muted">
                  {product.sku || 'No SKU'} · {product.unit || 'each'}
                </p>
              </div>
              <Badge tone="danger">0 left</Badge>
            </div>

            <div className="mt-3 flex flex-wrap items-end gap-2">
              <div className="min-w-[9rem] flex-1">
                <Label htmlFor={`restock-${product.id}`}>How many do you have now?</Label>
                <Input
                  id={`restock-${product.id}`}
                  type="number"
                  min="1"
                  step="1"
                  inputMode="numeric"
                  value={qty[product.id] ?? ''}
                  onChange={(e) => setQty((prev) => ({ ...prev, [product.id]: e.target.value }))}
                  placeholder="e.g. 20"
                />
              </div>
              <Button
                variant="brand"
                leftIcon={PackageCheck}
                onClick={() => restock(product)}
                loading={!!saving[product.id]}
              >
                Update stock
              </Button>
            </div>

            {!!errors[product.id] && (
              <p className="mt-2 flex items-start gap-1.5 text-chips text-danger-fg">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" strokeWidth={2} />
                {errors[product.id]}
              </p>
            )}
          </li>
        ))}
      </ul>
    </Modal>
  )
}
