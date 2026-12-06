// app/exhibition/vendor/[id]/page.jsx
// A single vendor's hub inside the exhibition — their stand, address and
// products. Browsing here filters the catalog to this vendor; adding items
// writes to the same exhibition cart (shared useExhibitionCart + product card,
// so this page can never drift from the shop or the all-products page).
'use client'

import { useEffect, useMemo, useState } from 'react'
import { useParams, useRouter } from 'next/navigation'
import { Bell, MapPin, Phone, Store } from 'lucide-react'
import ProtectedRoute from '../../../components/ProtectedRoute'
import CartStickyBar from '../../../components/CartStickyBar'
import ExhibitionCycleHint from '../../../components/ExhibitionCycleHint'
import ContinueShoppingBanner from '../../../components/ContinueShoppingBanner'
import BackLink from '../../../components/BackLink'
import useExhibitionShop from '../../../hooks/useExhibitionShop'
import useExhibitionCart from '../../../hooks/useExhibitionCart'
import ModuleClosedPanel from '../../../components/ModuleClosedPanel'
import Badge from '../../../components/ui/Badge'
import { thumbUrl } from '../../../../lib/imageUrl'
import Skeleton from '../../../components/ui/Skeleton'
import EmptyState from '../../../components/ui/EmptyState'
import ExhibitionProductCard from '../../../components/ExhibitionProductCard'
import ExhibitionLoadMore from '../../../components/ExhibitionLoadMore'
import { useAuth } from '../../../contexts/AuthContext'
import { vendorAboutLine, vendorShelfLabels } from '../../../../lib/exhibitionShelf'

function VendorHubContent() {
  const router = useRouter()
  const params = useParams()
  const vendorId = Number(params?.id)
  const { user } = useAuth()
  const memberId = String(user?.id || '').trim().toUpperCase()

  // The stand belongs to the delivery location the member is shopping, and
  // that is what the shop persists — the hook reads it, so a stand opened from
  // another branch's hub cannot show "0 products".
  const {
    catalog,
    stands: railStands,
    error,
    loading,
    products: standProducts,
    total: standTotal,
    hasMore,
    loadingMore,
    loadMore,
  } = useExhibitionShop({ pageSize: 24, initialVendorId: vendorId })
  const { addToCart, qtyOf, cartCount, cartTotal } = useExhibitionCart()
  const [following, setFollowing] = useState(false)
  const [followBusy, setFollowBusy] = useState(false)

  // Following a stand — one row per member+vendor. Followers are told when the
  // admin approves this stand's next product.
  useEffect(() => {
    if (!memberId || !vendorId) return
    let cancelled = false
    ;(async () => {
      try {
        const res = await fetch(`/api/exhibition/follows?member_id=${encodeURIComponent(memberId)}`, { cache: 'no-store' })
        const json = await res.json().catch(() => null)
        if (!cancelled && json?.ok) {
          setFollowing((json.vendors || []).some((v) => Number(v.vendor_id) === vendorId))
        }
      } catch {}
    })()
    return () => { cancelled = true }
  }, [memberId, vendorId])

  const toggleFollow = async () => {
    if (!memberId || followBusy) return
    setFollowBusy(true)
    try {
      const res = await fetch('/api/exhibition/follows', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ member_id: memberId, vendor_id: vendorId, follow: !following }),
      })
      const json = await res.json().catch(() => null)
      if (json?.ok) setFollowing(!!json.following)
    } catch {}
    setFollowBusy(false)
  }

  // The catalogue list now carries only what the grid and the featured rail
  // draw, so this page reads the stand's full record (about, opening hours,
  // pickup instructions, phone, WhatsApp, minimum order) when it opens — the
  // same shape as product-detail. The list entry paints the header at once and
  // the detail fills the rest in.
  const [detail, setDetail] = useState(null)
  const [detailDone, setDetailDone] = useState(false)
  useEffect(() => {
    if (!(vendorId > 0)) return undefined
    let cancelled = false
    setDetail(null)
    setDetailDone(false)
    fetch(`/api/exhibition/stand-detail?id=${vendorId}`)
      .then((r) => r.json())
      .then((json) => {
        if (cancelled) return
        if (json?.ok) setDetail(json.stand)
        setDetailDone(true)
      })
      .catch(() => {
        if (!cancelled) setDetailDone(true)
      })
    return () => {
      cancelled = true
    }
  }, [vendorId])

  const vendor = useMemo(() => {
    const listed = railStands?.find((v) => v.id === vendorId) || null
    if (!listed) return detail
    return { ...listed, ...(detail || {}) }
  }, [railStands, detail, vendorId])
  const products = standProducts

  if (!loading && catalog && !catalog.open) {
    return (
      <ProtectedRoute allowedRoles={['member']}>
        <div className="min-h-screen bg-canvas">
          <div aria-hidden="true" className="pointer-events-none fixed inset-0 overflow-hidden">
            <div className="absolute -top-32 -left-24 h-80 w-80 soft-wash rounded-full text-brand opacity-10 blur-3xl" />
            <div className="absolute top-1/3 -right-24 h-96 w-96 soft-wash rounded-full text-accent opacity-10 blur-3xl" />
          </div>
          <ModuleClosedPanel
            module="exhibition"
            variant="inline"
            hint={
              catalog?.cycle?.starts_at || catalog?.cycle?.ends_at ? (
                <ExhibitionCycleHint cycle={catalog.cycle} />
              ) : undefined
            }
            onViewOrders={() => router.push('/orders')}
            onBack={() => router.push('/my-coop')}
          />
        </div>
      </ProtectedRoute>
    )
  }

  return (
    <ProtectedRoute allowedRoles={['member']}>
      <div className="min-h-screen bg-canvas">
        <div aria-hidden="true" className="pointer-events-none fixed inset-0 overflow-hidden">
          <div className="absolute -top-32 -left-24 h-80 w-80 soft-wash rounded-full text-brand opacity-10 blur-3xl" />
          <div className="absolute top-1/3 -right-24 h-96 w-96 soft-wash rounded-full text-accent opacity-10 blur-3xl" />
        </div>

        <div className="relative p-fluid pb-28 sm:pb-32 md:pb-36 max-w-7xl mx-auto">
          {/* Without this, opening a stand left the member with no way back to
              the shop except the browser's own back button. */}
          <BackLink href="/exhibition" label="Back to shop" className="mb-3" />

          {/* Continue-shopping banner — surfaces food/ram carts here; the
              exhibition cart is already covered by the sticky cart bar. */}
          <ContinueShoppingBanner excludeModules={['exhibition']} className="mb-fluid-lg" />

          {/* Hero */}
          {!!error && (
            <div className="mb-4 rounded-xl border border-danger-border bg-danger-bg px-4 py-3 text-sm text-danger-fg">{error}</div>
          )}

          {loading ? (
            <div className="shelf-grid grid grid-cols-2 gap-2.5 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 xl:grid-cols-6 2xl:grid-cols-7">
              {Array.from({ length: 12 }).map((_, i) => (
                <Skeleton key={i} className="h-44 rounded-xl" />
              ))}
            </div>
          ) : !vendor ? (
            detailDone ? (
              <EmptyState icon={Store} title="Vendor not found" description="This stand isn't part of your branch's exhibition." />
            ) : (
              <div className="shelf-grid grid grid-cols-2 gap-2.5 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 xl:grid-cols-6 2xl:grid-cols-7">
                {Array.from({ length: 6 }).map((_, i) => (
                  <Skeleton key={i} className="h-44 rounded-xl" />
                ))}
              </div>
            )
          ) : (
            <>
              {/* Vendor header */}
              <div className="ui-card mb-fluid-lg overflow-hidden">
                {vendor.banner_url && (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={thumbUrl(vendor.banner_url, 1600)} alt={`${vendor.name} banner`} className="h-32 w-full object-cover sm:h-44" />
                )}
                <div className="flex flex-col gap-4 p-5 sm:flex-row sm:items-center sm:p-6">
                  <span className="flex h-14 w-14 shrink-0 items-center justify-center rounded-2xl bg-accent-subtle text-accent">
                    <Store className="h-7 w-7" strokeWidth={2} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h1 className="font-display text-h1 font-semibold tracking-tight text-fg">{vendor.name}</h1>
                      <Badge tone="accent" variant="subtle">
                        Vendor stand
                      </Badge>
                    </div>
                    <p className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-chips text-muted">
                      {vendor.address && (
                        <span className="inline-flex items-center gap-1">
                          <MapPin className="h-3 w-3" strokeWidth={2} />
                          {vendor.address}
                        </span>
                      )}
                      {vendor.phone && (
                        <span className="inline-flex items-center gap-1">
                          <Phone className="h-3 w-3" strokeWidth={2} />
                          {vendor.phone}
                        </span>
                      )}
                    </p>
                    {(vendor.stand_number || vendor.hall || vendor.opening_hours || Number(vendor.min_order || 0) > 0) && (
                      <p className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-chips text-muted">
                        {vendor.stand_number && <span>Stand {vendor.stand_number}</span>}
                        {vendor.hall && <span>{vendor.hall}</span>}
                        {vendor.opening_hours && <span>{vendor.opening_hours}</span>}
                        {Number(vendor.min_order || 0) > 0 && (
                          <span>Min order ₦{Number(vendor.min_order).toLocaleString()}</span>
                        )}
                      </p>
                    )}
                    <p className="mt-2 max-w-2xl text-sm leading-relaxed text-muted">
                      {vendorAboutLine(vendor)}
                    </p>
                    {vendorShelfLabels(vendor).length > 0 && (
                      <p className="mt-2 flex flex-wrap gap-1.5">
                        {vendorShelfLabels(vendor).map((label) => (
                          <span key={label} className="rounded-full bg-brand-subtle px-2 py-0.5 text-[10px] font-semibold text-brand-fg">
                            {label}
                          </span>
                        ))}
                      </p>
                    )}
                    {vendor.whatsapp && (
                      <a
                        href={`https://wa.me/${String(vendor.whatsapp).replace(/\D/g, '')}`}
                        target="_blank"
                        rel="noreferrer"
                        className="mt-1 inline-flex items-center gap-1 text-chips font-medium text-brand hover:underline"
                      >
                        <Phone className="h-3 w-3" strokeWidth={2} />
                        WhatsApp the stand
                      </a>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={toggleFollow}
                    disabled={followBusy || !memberId}
                    aria-pressed={following}
                    className={[
                      'inline-flex shrink-0 items-center gap-1.5 rounded-lg border px-3 py-2 text-chips font-semibold transition-colors duration-200 ease-sakani disabled:opacity-60',
                      following
                        ? 'border-brand bg-brand-subtle text-brand-fg'
                        : 'border-line bg-surface text-fg hover:border-line-strong',
                    ].join(' ')}
                  >
                    <Bell className="h-3.5 w-3.5" strokeWidth={2.2} />
                    {following ? 'Following' : 'Follow stand'}
                  </button>
                  <div className="shrink-0 rounded-xl border border-line bg-canvas/60 px-4 py-2 text-center">
                    <div className="text-xl font-bold text-fg">{standTotal.toLocaleString()}</div>
                    <div className="text-chips font-medium text-muted">Products</div>
                  </div>
                </div>
              </div>

              {vendor.pickup_instructions && (
                <div className="mb-fluid-lg rounded-xl border border-line bg-surface p-4">
                  <h2 className="text-sm font-semibold text-fg">Pickup instructions</h2>
                  <p className="mt-1 whitespace-pre-line text-chips text-muted">{vendor.pickup_instructions}</p>
                </div>
              )}

              {/* Products */}
              {products.length === 0 ? (
                <EmptyState
                  icon={Store}
                  title="Stand is empty"
                  description={
                    catalog?.cycle?.starts_at || catalog?.cycle?.ends_at ? (
                      <>
                        This vendor hasn&apos;t listed products yet —{' '}
                        <ExhibitionCycleHint cycle={catalog.cycle} />. Check back soon.
                      </>
                    ) : (
                      "This vendor hasn't listed products yet."
                    )
                  }
                />
              ) : (
                <div className="shelf-grid grid grid-cols-2 gap-2.5 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 xl:grid-cols-6 2xl:grid-cols-7">
                  {products.map((p, i) => (
                    <ExhibitionProductCard
                      key={p.id}
                      p={p}
                      qty={qtyOf(p.id)}
                      onAdd={(d) => addToCart(p, d)}
                      showVendor={false}
                      eager={i < 4}
                    />
                  ))}
                </div>
              )}

              {products.length > 0 && (
                <ExhibitionLoadMore
                  hasMore={hasMore}
                  loadingMore={loadingMore}
                  loadMore={loadMore}
                  loaded={products.length}
                  total={standTotal}
                />
              )}
            </>
          )}
        </div>

        {/* Sticky cart bar — shared component so every shopping surface stays in sync */}
        <CartStickyBar
          count={cartCount}
          total={cartTotal}
          onGoToCart={() => router.push('/exhibition/cart')}
        />
      </div>
    </ProtectedRoute>
  )
}

export default function VendorHubPage() {
  return <VendorHubContent />
}
