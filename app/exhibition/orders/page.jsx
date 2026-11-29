// app/exhibition/orders/page.jsx
// Member-facing 'My exhibition orders' — track each order through the
// Pending → Approved → Confirmed pipeline (Cancelled shows as a red state).
'use client'

import { useEffect, useMemo, useState } from 'react'
import Image from 'next/image'
import { thumbUrl } from '@/lib/imageUrl'
import { useRouter } from 'next/navigation'
import {
  CheckCircle2,
  MessageSquare,
  Package,
  Receipt,
  Star,
  Store,
} from 'lucide-react'
import ProtectedRoute from '../../components/ProtectedRoute'
import BackLink from '../../components/BackLink'
import { useAuth } from '../../contexts/AuthContext'
import useCartCount from '../../hooks/useCartCount'
import { writePendingIds, markPendingSeen } from '../../lib/exhibitionPendingBadge'
import Button from '../../components/ui/Button'
import Badge from '../../components/ui/Badge'
import EmptyState from '../../components/ui/EmptyState'
import Skeleton from '../../components/ui/Skeleton'
import ConfirmDialog from '../../components/ui/ConfirmDialog'
import { EXHIBITION_STATUS_META } from '../../components/ui/OrderStepper'
import { normalizeExhibitionStatus } from '@/lib/exhibitionStatus'
import ExhibitionOrderTimeline from '../../components/ExhibitionOrderTimeline'

const naira = (v) => `₦${Number(v || 0).toLocaleString()}`

const STATUS_META = EXHIBITION_STATUS_META

function fmtDate(iso) {
  if (!iso) return '—'
  try {
    return new Date(iso).toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })
  } catch {
    return '—'
  }
}

function ExhibitionOrdersContent() {
  const router = useRouter()
  const { user } = useAuth()
  const memberId = String(user?.id || '').trim().toUpperCase()

  // Live pending-exhibition badge wiring — announce after writing the key so
  // the Navbar's "awaiting approval" pill updates instantly.
  const { announceCart: announceExhPending } = useCartCount('exhibitionPending', { memberId })

  const [orders, setOrders] = useState([])
  const [confirming, setConfirming] = useState('')
  // Confirmation is final (it closes the order), so it goes through the same
  // dialog the Orders page uses instead of firing on a single stray tap.
  const [confirmTarget, setConfirmTarget] = useState('')
  const [notice, setNotice] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  // The order the member has just confirmed — confirmation is the natural
  // moment to ask how the exhibition felt, and that comment is what the home
  // page shows under "What people say".
  const [reviewFor, setReviewFor] = useState('')
  const [reviewText, setReviewText] = useState('')
  const [reviewRating, setReviewRating] = useState(5)
  const [reviewBusy, setReviewBusy] = useState(false)
  const [reviewed, setReviewed] = useState({})

  useEffect(() => {
    if (!memberId) return
    let cancelled = false
    ;(async () => {
      setLoading(true)
      setError('')
      try {
        const res = await fetch(`/api/exhibition/orders?member_id=${encodeURIComponent(memberId)}`, { cache: 'no-store' })
        const json = await res.json().catch(() => null)
        if (cancelled) return
        if (json?.ok) setOrders(json.orders || [])
        else setError(json?.error || 'Failed to load your exhibition orders')
      } catch {
        if (!cancelled) setError('Could not reach the Coop right now. Refresh to retry.')
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => { cancelled = true }
  }, [memberId])

  // ── Confirm receipt ──
  // The admin approves; the member's confirmation is what closes the order.
  // Ownership is decided server-side from the signed session, never from this
  // payload.
  const confirmReceipt = async () => {
    const orderId = confirmTarget
    if (!orderId || confirming) return
    setConfirming(orderId)
    setError('')
    setNotice('')
    try {
      const res = await fetch('/api/exhibition/orders/confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ order_id: orderId }),
      })
      const json = await res.json().catch(() => null)
      if (!res.ok || !json?.ok) {
        setConfirmTarget('')
        setError(json?.error || 'Could not confirm this order. Please try again.')
        return
      }
      setOrders((prev) =>
        prev.map((o) =>
          o.order_id === orderId ? { ...o, status: 'Confirmed', member_confirmed_at: json.confirmed_at } : o
        )
      )
      setNotice(
        json?.raffle?.eligible
          ? `Order ${orderId} confirmed. Thank you! You have earned a raffle ticket — it is in the draw.`
          : `Order ${orderId} confirmed. Thank you!`
      )
      setReviewFor(orderId)
      setReviewText('')
      setReviewRating(5)
      setConfirmTarget('')
    } catch {
      setConfirmTarget('')
      setError('Could not reach the Coop right now. Please try again.')
    } finally {
      setConfirming('')
    }
  }

  // The member's comment about the exhibition. It goes to the same reviews the
  // food distribution uses, so it lands in "What people say" on the home page
  // rather than in a second, quieter place.
  const submitReview = async (order) => {
    if (reviewBusy || !memberId) return
    setReviewBusy(true)
    setError('')
    try {
      const res = await fetch('/api/reviews', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          member_id: memberId,
          module: 'exhibition',
          order_id: order.order_id,
          rating: reviewRating,
          review_text: reviewText.trim(),
          reviewer_name: order.member_name_snapshot || '',
        }),
      })
      const json = await res.json().catch(() => null)
      if (!res.ok || !json?.ok) throw new Error(json?.error || 'Could not save your comment.')
      setReviewed((prev) => ({ ...prev, [order.order_id]: true }))
      setReviewFor('')
      setNotice('Thank you — your comment is now on the What people say section.')
    } catch (e) {
      setError(e.message || 'Could not save your comment.')
    } finally {
      setReviewBusy(false)
    }
  }

  // Pending exhibition orders — feeds the Navbar's "awaiting approval" badge.
  // This page IS the pending view, so the current queue is marked as SEEN
  // (fresh = false); the badge pulses only for genuinely new arrivals.
  useEffect(() => {
    try {
      if (!memberId) return
      const pendingOrders = orders.filter((o) => o.status === 'Pending')
      const pending = pendingOrders.length
      const ids = pendingOrders.map((o) => o.order_id)
      localStorage.setItem(`exhibitionPending_${memberId}`, String(pending))
      writePendingIds(memberId, ids)
      markPendingSeen(memberId, ids)
      announceExhPending({ qty: pending, fresh: false })
    } catch {}
  }, [memberId, orders, announceExhPending])

  const stats = useMemo(() => {
    const byStatus = { Pending: 0, Approved: 0, Confirmed: 0, Cancelled: 0 }
    let total = 0
    for (const o of orders) {
      if (byStatus[o.status] !== undefined) byStatus[o.status]++
      if (o.status !== 'Cancelled') total += Number(o.total_amount || 0)
    }
    return { byStatus, total }
  }, [orders])

  return (
    <ProtectedRoute allowedRoles={['member']}>
      <div className="min-h-screen bg-canvas">
        <div aria-hidden="true" className="pointer-events-none fixed inset-0 overflow-hidden">
          <div className="absolute -top-32 -left-24 h-80 w-80 soft-wash rounded-full text-brand opacity-10 blur-3xl" />
          <div className="absolute top-1/3 -right-24 h-96 w-96 soft-wash rounded-full text-accent opacity-10 blur-3xl" />
        </div>

        <div className="relative mx-auto max-w-4xl p-fluid pb-24">
          <BackLink href="/exhibition" label="Back to shop" className="mb-3" />

          {/* Hero */}
          <div className="mb-fluid-lg flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
            <div className="min-w-0">
              <div className="inline-flex items-center gap-1.5 rounded-full bg-accent-subtle px-fluid-xs py-fluid-2xs text-chips font-semibold uppercase tracking-wide text-accent">
                <Store className="h-3.5 w-3.5" strokeWidth={2.2} />
                My Exhibition Orders
              </div>
              <h1 className="mt-1.5 font-display text-h1 font-semibold tracking-tight text-fg">Track your orders</h1>
              <p className="mt-1 max-w-xl text-sm text-muted">
                Follow each order from Pending approval to Confirmed at your branch market.
              </p>
            </div>
          </div>

          {!!error && (
            <div className="mb-4 rounded-xl border border-danger-border bg-danger-bg px-4 py-3 text-sm text-danger-fg">{error}</div>
          )}

          {!!notice && (
            <div className="mb-4 rounded-xl border border-success-border bg-success-bg/60 px-4 py-3 text-sm text-success-fg">{notice}</div>
          )}

          {/* Summary strip */}
          {!loading && orders.length > 0 && (
            <div className="mb-fluid-lg grid grid-cols-2 gap-3 sm:grid-cols-4">
              <div className="ui-card p-3 text-center">
                <div className="text-xl font-bold tabular-nums text-warning-fg">{stats.byStatus.Pending}</div>
                <div className="text-chips font-medium text-muted">Pending</div>
              </div>
              <div className="ui-card p-3 text-center">
                <div className="text-xl font-bold tabular-nums text-info-fg">{stats.byStatus.Approved}</div>
                <div className="text-chips font-medium text-muted">Approved</div>
              </div>
              <div className="ui-card p-3 text-center">
                <div className="text-xl font-bold tabular-nums text-success-fg">{stats.byStatus.Confirmed}</div>
                <div className="text-chips font-medium text-muted">Confirmed</div>
              </div>
              <div className="ui-card p-3 text-center">
                <div className="text-xl font-bold tabular-nums text-fg">{naira(stats.total)}</div>
                <div className="text-chips font-medium text-muted">Order value</div>
              </div>
            </div>
          )}

          {/* Orders */}
          {loading ? (
            <div className="space-y-4">
              {[0, 1, 2].map((i) => (
                <Skeleton key={i} className="h-44 w-full rounded-2xl" />
              ))}
            </div>
          ) : orders.length === 0 ? (
            <EmptyState
              icon={Receipt}
              title="No exhibition orders yet"
              description="When you shop the exhibition, your orders will show up here with live status."
            >
              <Button leftIcon={Store} onClick={() => router.push('/exhibition')}>
                Browse Exhibition
              </Button>
            </EmptyState>
          ) : (
            <div className="space-y-4">
              {orders.map((o) => {
                const meta = STATUS_META[normalizeExhibitionStatus(o.status)] || { tone: 'neutral', label: o.status, icon: Package }
                const StatusIcon = meta.icon
                return (
                  <div key={o.id} className="ui-card overflow-hidden">
                    {/* Order header */}
                    <div className="flex flex-col gap-3 border-b border-line bg-subtle/50 p-4 sm:flex-row sm:items-center sm:justify-between">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-bold tabular-nums text-fg">{o.order_id}</span>
                          <Badge tone={meta.tone} variant="subtle" icon={StatusIcon}>
                            {meta.label}
                          </Badge>
                        </div>
                        <div className="mt-1 text-chips text-muted">{fmtDate(o.created_at)}</div>
                      </div>
                      <div className="flex flex-wrap items-center justify-end gap-3">
                        <div className="text-right">
                          <div className="text-chips font-medium text-muted">{o.payment_option}</div>
                          <div className="text-sm font-bold tabular-nums text-fg">{naira(o.total_amount)}</div>
                        </div>
                        {(() => {
                          const vendorId = (o.lines || []).find((l) => l.vendor_id)?.vendor_id
                          if (!vendorId) return null
                          return (
                            <button
                              type="button"
                              onClick={() => router.push(`/exhibition/messages?vendor_id=${vendorId}`)}
                              className="inline-flex items-center gap-1.5 rounded-lg border border-line px-2.5 py-1.5 text-chips font-medium text-brand transition-colors hover:bg-brand-subtle"
                            >
                              <MessageSquare className="h-3.5 w-3.5" strokeWidth={2} />
                              Message vendor
                            </button>
                          )
                        })()}
                      </div>
                    </div>

                    {/* Progress */}
                    <div className="border-b border-line px-4 py-4">
                      <ExhibitionOrderTimeline order={o} />
                    </div>

                    {/* Member confirmation — the final step of the transaction */}
                    {o.status === 'Approved' && (
                      <div className="flex flex-col gap-2 border-b border-line bg-success-bg/40 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
                        <div className="min-w-0">
                          <p className="text-sm font-semibold text-fg">Did you receive your goods?</p>
                          <p className="text-chips text-muted">Confirm once the goods are in your hands.</p>
                        </div>
                        <Button
                          leftIcon={CheckCircle2}
                          onClick={() => setConfirmTarget(o.order_id)}
                          disabled={!!confirming}
                        >
                          {confirming === o.order_id ? 'Confirming…' : 'Confirm received'}
                        </Button>
                      </div>
                    )}
                    {o.status === 'Confirmed' && (
                      <div className="flex items-center gap-2 border-b border-line bg-success-bg/40 px-4 py-3 text-sm text-success-fg">
                        <CheckCircle2 className="h-4 w-4 shrink-0" strokeWidth={2.2} />
                        <span>Receipt confirmed{o.member_confirmed_at ? ` · ${fmtDate(o.member_confirmed_at)}` : ''}</span>
                      </div>
                    )}

                    {/* The comment, asked for right after the member confirms */}
                    {o.order_id === reviewFor && !reviewed[o.order_id] && (
                      <div className="border-b border-line bg-subtle/40 px-4 py-3">
                        <p className="text-sm font-semibold text-fg">How was the exhibition?</p>
                        <p className="text-chips text-muted">
                          Your comment appears in “What people say” on the home page.
                        </p>
                        <div className="mt-2 flex items-center gap-1">
                          {[1, 2, 3, 4, 5].map((n) => (
                            <button
                              key={n}
                              type="button"
                              onClick={() => setReviewRating(n)}
                              aria-label={`${n} star${n === 1 ? '' : 's'}`}
                              className="rounded p-0.5 text-warning-fg transition-transform hover:scale-110"
                            >
                              <Star
                                className="h-5 w-5"
                                strokeWidth={2}
                                fill={n <= reviewRating ? 'currentColor' : 'none'}
                              />
                            </button>
                          ))}
                        </div>
                        <textarea
                          value={reviewText}
                          onChange={(e) => setReviewText(e.target.value)}
                          rows={3}
                          maxLength={600}
                          placeholder="Enter how the exhibition went for you — what you bought, how the stand treated you."
                          className="mt-2 w-full rounded-xl border border-line bg-surface px-3 py-2 text-sm text-fg placeholder:text-muted focus:border-brand focus:outline-none focus:ring-2 focus:ring-brand/30"
                        />
                        <div className="mt-2 flex flex-wrap justify-end gap-2">
                          <Button variant="ghost" size="sm" onClick={() => setReviewFor('')} disabled={reviewBusy}>
                            Maybe later
                          </Button>
                          <Button size="sm" onClick={() => submitReview(o)} loading={reviewBusy}>
                            Post comment
                          </Button>
                        </div>
                      </div>
                    )}
                    {reviewed[o.order_id] ? (
                      <div className="border-b border-line bg-subtle/30 px-4 py-2.5 text-chips text-muted">
                        Thank you — your comment is on the What people say section.
                      </div>
                    ) : null}

                    {/* Lines */}
                    <div className="divide-y divide-line-subtle">
                      {(o.lines || []).map((l) => (
                        <div key={l.id} className="flex items-center gap-3 p-3.5">
                          <div className="relative h-12 w-12 shrink-0 overflow-hidden rounded-lg bg-subtle">
                            <Image
                              src={thumbUrl(l.image_url || '/images/items/placeholder.svg', 128)}
                              alt={l.product_name}
                              fill
                              sizes="48px"
                              className="object-contain"
                              onError={(e) => {
                                e.currentTarget.src = '/images/items/placeholder.svg'
                              }}
                            />
                          </div>
                          <div className="min-w-0 flex-1">
                            <div className="truncate text-sm font-medium text-fg">{l.product_name}</div>
                            <div className="text-chips text-muted">
                              {l.qty} × {naira(l.final_price)} {l.unit ? `· ${l.unit}` : ''}
                            </div>
                          </div>
                          <div className="text-sm font-bold tabular-nums text-fg">{naira(l.amount)}</div>
                        </div>
                      ))}
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </div>

      <ConfirmDialog
        open={!!confirmTarget}
        onClose={() => (confirming ? null : setConfirmTarget(''))}
        onConfirm={confirmReceipt}
        title="Confirm you received this order?"
        message={
          confirmTarget
            ? `Order ${confirmTarget}. This closes the order and cannot be undone.`
            : ''
        }
        confirmLabel="Yes, confirm received"
        variant="brand"
        loading={!!confirming}
      />
    </ProtectedRoute>
  )
}

export default function ExhibitionOrdersPage() {
  return <ExhibitionOrdersContent />
}
