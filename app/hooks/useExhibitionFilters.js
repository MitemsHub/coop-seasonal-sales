'use client'

// app/hooks/useExhibitionFilters.js
// The shelf query: text, shelf, stock, offers, price and sort.
//
// This hook used to filter the products itself, because the whole catalogue
// was already in the browser. The catalogue is now paged by the database, so
// this owns the *filter state* only: the surfaces render it as a query, and
// the counts/labels it shows come from the server's facets. That keeps the
// shop and the full catalogue identical without either of them holding 9,000
// products.
import { useCallback, useMemo, useState } from 'react'
import { SHELVES } from '@/lib/exhibitionShelf'

export const LOW_STOCK = 5

export const EXHIBITION_SORTS = [
  { value: 'recommended', label: 'Recommended' },
  { value: 'price-asc', label: 'Price: low to high' },
  { value: 'price-desc', label: 'Price: high to low' },
  { value: 'discount', label: 'Biggest discount' },
  { value: 'name', label: 'Name A–Z' },
]

const BY_KEY = new Map(SHELVES.map((s) => [s.key, s]))
const OTHER = { key: 'other', label: 'Other goods', icon: 'Package' }

export default function useExhibitionFilters({ facets = null, suggestions = [], standSuggestions = [] } = {}) {
  const [search, setSearch] = useState('')
  const [shelf, setShelf] = useState(null)
  const [stockOnly, setStockOnly] = useState(false)
  const [offerOnly, setOfferOnly] = useState(false)
  const [minPrice, setMinPrice] = useState('')
  const [maxPrice, setMaxPrice] = useState('')
  const [sort, setSort] = useState('recommended')

  // Pills come from the server's shelf counts, with the shop's own labels and
  // icons, so a shelf can never drift from what the grid can filter by.
  const shelves = useMemo(() => {
    const counts = Array.isArray(facets?.shelves) ? facets.shelves : []
    return counts
      .map((row) => {
        const shelfInfo = BY_KEY.get(row.key) || (row.key === OTHER.key ? OTHER : null)
        if (!shelfInfo) return null
        return {
          key: shelfInfo.key,
          label: shelfInfo.label,
          icon: shelfInfo.icon,
          count: Number(row.count || 0),
        }
      })
      .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
  }, [facets])

  const priceBounds = useMemo(
    () => ({ min: Number(facets?.price_min || 0), max: Number(facets?.price_max || 0) }),
    [facets]
  )

  const q = search.trim().toLowerCase()
  const priceFilters = minPrice !== '' || (maxPrice !== '' && Number(maxPrice) > 0)
  const activeCount =
    (shelf ? 1 : 0) + (stockOnly ? 1 : 0) + (offerOnly ? 1 : 0) + (priceFilters ? 1 : 0)

  const reset = useCallback(() => {
    setShelf(null)
    setStockOnly(false)
    setOfferOnly(false)
    setMinPrice('')
    setMaxPrice('')
  }, [])

  // Changing anything restarts the grid from the first page.
  const signature = `${q}|${shelf}|${stockOnly}|${offerOnly}|${minPrice}|${maxPrice}|${sort}`

  const activeShelf = shelves.find((s) => s.key === shelf) || null

  return {
    // text
    search,
    setSearch,
    q,
    suggestions,
    standSuggestions,
    // shelf
    shelf,
    setShelf,
    shelves,
    activeShelf,
    // refinements
    stockOnly,
    setStockOnly,
    offerOnly,
    setOfferOnly,
    minPrice,
    setMinPrice,
    maxPrice,
    setMaxPrice,
    priceBounds,
    activeCount,
    reset,
    // result
    sort,
    setSort,
    isFiltering: !!q || activeCount > 0,
    signature,
  }
}
