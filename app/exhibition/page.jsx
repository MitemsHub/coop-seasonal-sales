// app/exhibition/page.jsx
// Member-facing Coop Exhibition home.
//
//   1. pickup location, front and centre (stands and stock belong to it)
//   2. the sticky discovery bar — search (products and stands), category pills,
//      in-stock / on-offer / price refinements and sort
//   3. Featured stands — an auto-sliding rail of shopfront cards
//   4. the branch's shelf, a page at a time as the member scrolls
//
// The catalogue is filtered, sorted and counted by the database and arrives 24
// products at a time (useExhibitionShop). It used to arrive whole — 9,148
// products, 6.6MB — so the browser could filter it locally, which took 8–12
// seconds before the first card appeared.
'use client'

import { useMemo, useState } from 'react'
import { useRouter } from 'next/navigation'
import { MapPin, Store } from 'lucide-react'
import ProtectedRoute from '../components/ProtectedRoute'
import ExhibitionCycleHint from '../components/ExhibitionCycleHint'
import ContinueShoppingBanner from '../components/ContinueShoppingBanner'
import ExhibitionHubs from '../components/ExhibitionHubs'
import ExhibitionFilterBar from '../components/ExhibitionFilterBar'
import ExhibitionProductCard from '../components/ExhibitionProductCard'
import ExhibitionProductSkeleton from '../components/ExhibitionProductSkeleton'
import ExhibitionLoadMore from '../components/ExhibitionLoadMore'
import CartStickyBar from '../components/CartStickyBar'
import DeliveryLocationGuide from '../components/DeliveryLocationGuide'
import useExhibitionShop from '../hooks/useExhibitionShop'
import useExhibitionCart from '../hooks/useExhibitionCart'
import ModuleClosedPanel from '../components/ModuleClosedPanel'
import AmbientBackdrop from '../components/AmbientBackdrop'
import Skeleton from '../components/ui/Skeleton'
import { vendorDeclared } from '../../lib/exhibitionVendorCategories'

function ExhibitionShopContent() {
  const router = useRouter()
  const {
    catalog,
    stands: railStands,
    standsLoading,
    products,
    total,
    hasMore,
    loading,
    loadingMore,
    error,
    loadMore,
    filters,
    facets,
    availableBranches,
    branchCode,
    branchName,
    changeBranch,
    hasChosenLocation,
    branchTotal,
  } = useExhibitionShop({ pageSize: 24 })
  const { addToCart, qtyOf, cartCount, cartTotal } = useExhibitionCart()

  const { q, activeShelf, isFiltering } = filters

  // Delivery-location guide — open as soon as the shop page mounts, so the
  // member picks or checks the location above before they pick items.
  const [locationGuideOpen, setLocationGuideOpen] = useState(true)

  // Stands come from the season's vendor list (117 rows) plus the server's
  // per-stand product counts — not from the loaded page, so the rail does not
  // thin out as the member scrolls.
  const vendorCounts = useMemo(() => {
    const map = {}
    for (const v of facets?.vendors || []) map[Number(v.id)] = Number(v.count || 0)
    return map
  }, [facets])

  const productsByVendor = useMemo(() => {
    const map = {}
    for (const p of products) {
      if (!map[p.vendor_id]) map[p.vendor_id] = []
      map[p.vendor_id].push(p)
    }
    return map
  }, [products])

  // The rail's list arrives from its own cached request; until it does, its
  // size comes from the per-stand facet counts the product page already has.
  const sellableStands = useMemo(
    () => railStands.filter((v) => (vendorCounts[Number(v.id)] || 0) > 0),
    [railStands, vendorCounts]
  )
  const standCount = railStands.length ? sellableStands.length : (facets?.vendors || []).length

  const stands = useMemo(() => {
    if (!q) return sellableStands
    return sellableStands.filter((v) =>
      `${v.name} ${v.category || vendorDeclared(v.name) || ''} ${v.hall || ''} ${v.address || ''}`
        .toLowerCase()
        .includes(q)
    )
  }, [sellableStands, q])


  // ── Closed state ─────────────────────────────────────────────────
  if (!loading && catalog && !catalog.open) {
    return (
      <ProtectedRoute allowedRoles={['member']}>
        <div className="relative isolate min-h-screen bg-canvas">
          <AmbientBackdrop />
          <div className="relative z-10">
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
        </div>
      </ProtectedRoute>
    )
  }

  const heading = activeShelf
    ? `${activeShelf.label} · ${total}`
    : isFiltering
      ? `${total} product${total === 1 ? '' : 's'} match`
      : `Products at this location · ${total}`

  return (
    <ProtectedRoute allowedRoles={['member']}>
      <div className="relative isolate min-h-screen bg-canvas">
        <AmbientBackdrop />

        <div className="relative z-10 p-fluid pb-28 sm:pb-32 md:pb-36 max-w-7xl mx-auto">
          <ContinueShoppingBanner excludeModules={['exhibition']} className="mb-fluid-lg" />

          {/* Hero */}
          <div className="mb-fluid-md flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
            <div className="min-w-0">
              <div className="inline-flex items-center gap-1.5 rounded-full bg-accent-subtle px-fluid-xs py-fluid-2xs text-chips font-semibold uppercase tracking-wide text-accent">
                <Store className="h-3.5 w-3.5" strokeWidth={2.2} />
                Coop Exhibition
              </div>
              <h1 className="mt-1.5 font-display text-[1.0625rem] font-semibold tracking-tight text-fg sm:text-h1">
                {catalog?.cycle?.name ? catalog.cycle.name : 'The Exhibition Shop'}
              </h1>
              <p className="mt-1 text-sm text-muted">
                {loading
                  ? 'Loading this season…'
                  : !hasChosenLocation
                    ? 'Choose your delivery location to see the stands and products.'
                    : `${standCount} stand${standCount === 1 ? '' : 's'} · ${branchTotal.toLocaleString()} product${branchTotal === 1 ? '' : 's'}${catalog?.cycle?.ends_at ? ` · ends ${new Date(catalog.cycle.ends_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}` : ''}`}
              </p>
            </div>

            <div className="flex shrink-0 flex-wrap items-center gap-2">
              {hasChosenLocation && branchName && (
                <span className="inline-flex items-center gap-1.5 rounded-full border border-line bg-surface px-3 py-1.5 text-chips font-medium text-brand">
                  <MapPin className="h-3.5 w-3.5" strokeWidth={2.2} />
                  Pickup: <span className="font-semibold">{branchName}</span>
                </span>
              )}
              <span className="inline-flex items-center gap-1.5 rounded-full border border-line bg-surface px-3 py-1.5 text-chips font-medium text-muted">
                <span className="h-1.5 w-1.5 rounded-full bg-success-fg" />
                {loading ? 'Checking…' : catalog?.open ? 'Market open' : 'Market closed'}
              </span>
            </div>
          </div>

          {!!error && (
            <div className="mb-4 rounded-xl border border-danger-border bg-danger-bg px-4 py-3 text-sm text-danger-fg">{error}</div>
          )}

          {/* 1 — Delivery location */}
          {availableBranches.length > 0 && (
            <div className="mb-4 rounded-2xl border border-line bg-surface p-3 sm:p-4">
              <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex min-w-0 items-center gap-2.5">
                  <span className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-accent-subtle text-accent">
                    <MapPin className="h-4 w-4" strokeWidth={2} />
                  </span>
                  <div className="min-w-0">
                    <h2 className="text-sm font-semibold text-fg">Select your Delivery Location</h2>
                    <p className="truncate text-chips text-muted">
                      {hasChosenLocation
                        ? `${branchName} · stands and pickup shown for this location`
                        : 'Pick a location to see the stands and products'}
                    </p>
                  </div>
                </div>
                <select
                  id="delivery-location"
                  value={hasChosenLocation ? branchCode : ''}
                  onChange={(e) => changeBranch(e.target.value)}
                  aria-label="Select your Delivery Location"
                  className="w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm font-medium text-fg focus:border-brand focus:outline-none sm:w-64"
                >
                  <option value="" disabled>
                    Select your location
                  </option>
                  {availableBranches.map((b) => (
                    <option key={b.code} value={b.code}>{b.name}</option>
                  ))}
                </select>
              </div>
            </div>
          )}

          {/* 2 — Sticky discovery bar */}
          {hasChosenLocation && <ExhibitionFilterBar filters={filters} className="mb-4" />}

          {loading ? (
            <>
              <div className="mb-6 flex gap-3 overflow-hidden">
                {[0, 1, 2].map((i) => (
                  <Skeleton key={i} className="h-[148px] w-[calc(50%-6px)] shrink-0 rounded-2xl sm:w-[calc(33.333%-8px)] lg:w-[calc(25%-9px)] xl:w-[calc(20%-9.6px)]" />
                ))}
              </div>
              <div className="shelf-grid grid grid-cols-2 gap-2.5 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 xl:grid-cols-6 2xl:grid-cols-7">
                {Array.from({ length: 12 }).map((_, i) => (
                  <ExhibitionProductSkeleton key={i} />
                ))}
              </div>
            </>
          ) : !hasChosenLocation ? (
            <div className="rounded-2xl border border-line bg-surface px-4 py-10 text-center">
              <span className="mx-auto inline-flex h-11 w-11 items-center justify-center rounded-xl bg-accent-subtle text-accent">
                <MapPin className="h-5 w-5" strokeWidth={2} />
              </span>
              <p className="mt-3 text-sm font-semibold text-fg">Choose your delivery location to see this shop</p>
              <p className="mx-auto mt-1 max-w-md text-chips text-muted">
                Use the Select your Delivery Location box above. The stands, prices and pickup point change with it.
              </p>
            </div>
          ) : (
            <>
              {/* 3 — Featured stands (sliding rail) */}
              <div className="mb-6">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1 text-chips font-medium uppercase tracking-wider text-muted">
                    <Store className="h-3 w-3" strokeWidth={2.2} />
                    Featured stands
                  </span>
                  <span className="flex items-center gap-2">
                    <span className="text-chips text-muted">
                      {stands.length.toLocaleString()} stand{stands.length === 1 ? '' : 's'}
                    </span>
                    <button
                      type="button"
                      onClick={() => router.push('/exhibition/stands')}
                      className="inline-flex h-8 items-center rounded-lg border border-line bg-surface px-3 text-chips font-semibold text-fg transition-colors duration-200 ease-sakani hover:bg-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40"
                    >
                      View all
                    </button>
                  </span>
                </div>

                {standsLoading ? (
                  <div className="mb-6 flex gap-3 overflow-hidden">
                    {[0, 1, 2].map((i) => (
                      <Skeleton key={i} className="h-[148px] w-[calc(50%-6px)] shrink-0 rounded-2xl sm:w-[calc(33.333%-8px)] lg:w-[calc(25%-9px)] xl:w-[calc(20%-9.6px)]" />
                    ))}
                  </div>
                ) : stands.length === 0 ? (
                  <div className="rounded-2xl border border-line-subtle bg-subtle/40 px-4 py-6 text-center">
                    <p className="text-sm font-medium text-fg">
                      {q ? `No stands match “${filters.search.trim()}”` : 'No stands at this location yet'}
                    </p>
                    <p className="mt-0.5 text-chips text-muted">
                      {q ? 'Try another name, or clear the search.' : 'The stands are still setting up here.'}
                    </p>
                  </div>
                ) : (
                  <ExhibitionHubs
                    vendors={stands}
                    vendorCounts={vendorCounts}
                    productsByVendor={productsByVendor}
                  />
                )}
              </div>

              {/* 4 — Products at this location */}
              {total > 0 && (
                <div>
                  <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                    <span className="text-chips font-medium uppercase tracking-wider text-muted">
                      {heading}
                    </span>
                    {!isFiltering && (
                      <button
                        type="button"
                        onClick={() => router.push('/exhibition/all')}
                        className="inline-flex h-8 items-center rounded-lg border border-line bg-surface px-3 text-chips font-semibold text-fg transition-colors duration-200 ease-sakani hover:bg-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40"
                      >
                        View all
                      </button>
                    )}
                  </div>
                  <div className="shelf-grid grid grid-cols-2 gap-2.5 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 xl:grid-cols-6 2xl:grid-cols-7">
                    {products.map((p, i) => (
                      <ExhibitionProductCard
                        key={p.id}
                        p={p}
                        qty={qtyOf(p.id)}
                        onAdd={(d) => addToCart(p, d)}
                        eager={i < 4}
                      />
                    ))}
                  </div>

                  <ExhibitionLoadMore
                    hasMore={hasMore}
                    loadingMore={loadingMore}
                    loadMore={loadMore}
                    loaded={products.length}
                    total={total}
                  />
                </div>
              )}

              {total === 0 && (
                <div className="rounded-2xl border border-line-subtle bg-subtle/40 px-4 py-6 text-center">
                  <p className="text-sm font-medium text-fg">
                    {isFiltering ? 'No products match your filters' : 'No products at this location yet'}
                  </p>
                  <p className="mt-0.5 text-chips text-muted">
                    {isFiltering ? 'Try another shelf, or clear the search.' : 'The stands are still setting up.'}
                  </p>
                </div>
              )}
            </>
          )}
        </div>

        <DeliveryLocationGuide
          open={locationGuideOpen && availableBranches.length > 0}
          onClose={() => setLocationGuideOpen(false)}
          hint="Select your delivery location before you shop."
          detail={null}
        />

        <CartStickyBar
          count={cartCount}
          total={cartTotal}
          onGoToCart={() => router.push('/exhibition/cart')}
        />
      </div>
    </ProtectedRoute>
  )
}

export default function ExhibitionPage() {
  return <ExhibitionShopContent />
}
