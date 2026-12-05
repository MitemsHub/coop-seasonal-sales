'use client'

// app/components/ExhibitionCatalog.jsx
// The full exhibition catalogue surface. Used by /exhibition/all. Renders one
// shared shop state (useExhibitionShop): search, shelf pills, stock/offer/price
// refinements, sort, the stand filter and a page of 24 at a time.
//
// `beforeGrid` lets a page slot content between the filters and the grid.
import { useMemo } from 'react'
import { useRouter } from 'next/navigation'
import { Store } from 'lucide-react'
import CartStickyBar from './CartStickyBar'
import ExhibitionCycleHint from './ExhibitionCycleHint'
import useExhibitionCart from '../hooks/useExhibitionCart'
import SearchableSelect from './ui/SearchableSelect'
import EmptyState from './ui/EmptyState'
import ExhibitionFilterBar from './ExhibitionFilterBar'
import ExhibitionProductCard from './ExhibitionProductCard'
import ExhibitionProductSkeleton from './ExhibitionProductSkeleton'
import ExhibitionLoadMore from './ExhibitionLoadMore'

export default function ExhibitionCatalog({ shop, showVendor = true, beforeGrid = null }) {
  const router = useRouter()
  const { addToCart, qtyOf, cartCount, cartTotal } = useExhibitionCart()
  const {
    catalog,
    products,
    total,
    hasMore,
    loading,
    loadingMore,
    error,
    loadMore,
    filters,
    facets,
    vendorId,
    setVendorId,
  } = shop

  // The stand filter offers the stands that actually hold products, with the
  // server's counts, so an empty stand never appears in the list.
  const vendorsWithProducts = useMemo(() => {
    const counts = new Map((facets?.vendors || []).map((v) => [Number(v.id), Number(v.count || 0)]))
    return (catalog?.vendors || [])
      .filter((v) => counts.get(Number(v.id)) > 0)
      .map((v) => ({ ...v, count: counts.get(Number(v.id)) }))
  }, [catalog, facets])

  return (
    <>
      {!!error && (
        <div className="mb-4 rounded-xl border border-danger-border bg-danger-bg px-4 py-3 text-sm text-danger-fg">{error}</div>
      )}

      <ExhibitionFilterBar filters={filters} className="mb-4" />

      {/* Vendor hub selector — a searchable combobox so the filter stays
          usable no matter how many stands the branch has. */}
      <div className="mb-5 flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center gap-1 text-chips font-medium uppercase tracking-wider text-muted">
          <Store className="h-3 w-3" strokeWidth={2.2} />
          Vendor hubs
        </span>
        <SearchableSelect
          options={vendorsWithProducts.map((v) => ({ value: String(v.id), label: `${v.name} (${v.count})` }))}
          value={vendorId == null ? null : String(vendorId)}
          onSelect={(v) => setVendorId(v == null ? null : Number(v))}
          allLabel={`All vendors (${vendorsWithProducts.length})`}
          ariaLabel="Filter by vendor hub"
          className="w-full sm:w-72"
        />
      </div>

      {/* Page-slot content (a page's own content above the grid) */}
      {!loading && beforeGrid}

      {/* Product grid */}
      {loading ? (
        <div className="shelf-grid grid grid-cols-2 gap-2.5 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 xl:grid-cols-6 2xl:grid-cols-7">
          {Array.from({ length: 12 }).map((_, i) => (
            <ExhibitionProductSkeleton key={i} />
          ))}
        </div>
      ) : products.length === 0 ? (
        <EmptyState
          icon={Store}
          title="Nothing here yet"
          description={
            filters.isFiltering || vendorId
              ? 'No products match your filters. Try clearing them.'
              : catalog?.cycle?.starts_at || catalog?.cycle?.ends_at
                ? (
                    <>
                      Vendors are still setting up their stands —{' '}
                      <ExhibitionCycleHint cycle={catalog.cycle} />. Check back soon.
                    </>
                  )
                : 'Vendors are still setting up their stands. Check back soon.'
          }
        />
      ) : (
        <>
          <div className="shelf-grid grid grid-cols-2 gap-2.5 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 xl:grid-cols-6 2xl:grid-cols-7">
            {products.map((p, i) => (
              <ExhibitionProductCard
                key={p.id}
                p={p}
                qty={qtyOf(p.id)}
                onAdd={(d) => addToCart(p, d)}
                showVendor={showVendor}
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
        </>
      )}

      {/* Sticky cart bar — shared component so every shopping surface stays in sync */}
      <CartStickyBar
        count={cartCount}
        total={cartTotal}
        subtitle="Co-op approved member prices"
        onGoToCart={() => router.push('/exhibition/cart')}
      />
    </>
  )
}
