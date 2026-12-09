'use client'

// app/hooks/useExhibitionShop.js
// The member shop's data: the catalogue page, its filters, the delivery
// location and the next page.
//
// One page of 24 at a time (the catalogue endpoint filters, sorts and counts
// in SQL). Loading more appends the next page; changing a filter starts again
// from the first. Everything a surface needs to render the shop comes back
// from here so the shop, the full catalogue and a stand's hub cannot drift.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import useExhibitionFilters from './useExhibitionFilters'
import { useAuth } from '../contexts/AuthContext'

const STORAGE_KEY = 'exhibitionDeliveryBranch'
const SEARCH_DEBOUNCE_MS = 250

export default function useExhibitionShop({ pageSize = 24, initialVendorId = null, enabled = true } = {}) {
  const { user } = useAuth()
  const memberId = String(user?.id || '').trim().toUpperCase()

  // ── Delivery location ────────────────────────────────────────────
  // The saved location can only be read once the member is known — the key is
  // per member, and the session resolves after the first render. Reading it
  // here rather than in the state's initialiser is what lets the first
  // catalogue and rail requests go out together, with the right location.
  const [pickedBranch, setPickedBranch] = useState('')
  // True only when the member picks a location themselves. The shop shows its
  // stock after that, so nobody browses a location they did not choose.
  const [choiceMade, setChoiceMade] = useState(false)
  const savedBranch = useMemo(() => {
    if (!memberId) return ''
    try {
      return localStorage.getItem(`${STORAGE_KEY}_${memberId}`) || ''
    } catch {
      return ''
    }
  }, [memberId])
  // A member who has never changed location shops their own branch, which the
  // session already knows — so the first request has a location to name even
  // before anything is saved.
  const ownBranchCode = String(user?.branchCode || '')
  const branchCode = pickedBranch || savedBranch || ownBranchCode

  const changeBranch = useCallback(
    (code) => {
      setPickedBranch(code || '')
      setChoiceMade(true)
      try {
        localStorage.setItem(`${STORAGE_KEY}_${memberId}`, code || '')
      } catch {}
    },
    [memberId]
  )

  // ── Filters ──────────────────────────────────────────────────────
  // The stand filter belongs here rather than in each surface, so the shop's
  // grid and the all-products page page through the same query.
  const [vendorId, setVendorId] = useState(initialVendorId ? Number(initialVendorId) : null)
  const [facets, setFacets] = useState(null)
  const [suggestions, setSuggestions] = useState([])
  const [standSuggestions, setStandSuggestions] = useState([])
  const filters = useExhibitionFilters({ facets, suggestions, standSuggestions })

  // Typing should not fire a request per keystroke; everything else is instant.
  const [queryText, setQueryText] = useState(filters.q)
  useEffect(() => {
    const timer = setTimeout(() => setQueryText(filters.q), SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [filters.q])

  // ── Catalogue pages ──────────────────────────────────────────────
  const [catalog, setCatalog] = useState(null)
  // The rail's stands arrive on their own cached request (they are ~26KB and do
  // not change as the member scrolls), so a product page carries products and
  // facet counts only.
  const [stands, setStands] = useState([])
  const [standsLoading, setStandsLoading] = useState(true)
  const [products, setProducts] = useState([])
  const [total, setTotal] = useState(0)
  const [hasMore, setHasMore] = useState(false)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState('')
  const requestRef = useRef(0)

  const params = useMemo(() => {
    const p = new URLSearchParams({ limit: String(pageSize) })
    if (memberId) p.set('member_id', memberId)
    if (branchCode) p.set('branch_code', branchCode)
    if (queryText) p.set('q', queryText)
    if (filters.shelf) p.set('shelf', filters.shelf)
    if (filters.stockOnly) p.set('in_stock', '1')
    if (filters.offerOnly) p.set('offers', '1')
    if (Number(filters.minPrice) > 0) p.set('min_price', String(Math.trunc(Number(filters.minPrice))))
    if (Number(filters.maxPrice) > 0) p.set('max_price', String(Math.trunc(Number(filters.maxPrice))))
    if (filters.sort) p.set('sort', filters.sort)
    if (vendorId) p.set('vendor_id', String(vendorId))
    return p.toString()
  }, [
    memberId,
    branchCode,
    queryText,
    filters.shelf,
    filters.stockOnly,
    filters.offerOnly,
    filters.minPrice,
    filters.maxPrice,
    filters.sort,
    vendorId,
    pageSize,
  ])

  useEffect(() => {
    if (!enabled || !memberId) {
      setLoading(false)
      return undefined
    }
    const ticket = ++requestRef.current
    const controller = new AbortController()
    setLoading(true)
    setError('')

    fetch(`/api/exhibition/catalog?${params}`, { signal: controller.signal })
      .then((r) => r.json())
      .then((json) => {
        if (ticket !== requestRef.current) return
        if (!json?.ok) {
          setError(json?.error || 'Failed to load the exhibition')
          setProducts([])
          setTotal(0)
          setHasMore(false)
          return
        }
        setCatalog(json)
        setProducts(json.products || [])
        setTotal(Number(json.total || 0))
        setHasMore(Boolean(json.has_more))
        setFacets(json.facets || null)
      })
      .catch((e) => {
        if (e?.name === 'AbortError' || ticket !== requestRef.current) return
        setError('Could not reach the Coop right now. Refresh to retry.')
      })
      .finally(() => {
        if (ticket === requestRef.current) setLoading(false)
      })

    return () => controller.abort()
  }, [params, enabled, memberId])

  // ── The rail ─────────────────────────────────────────────────────
  // Its request goes out with the first catalogue page, from the saved pickup
  // location, so the strip lands with the grid instead of a beat after it. The
  // catalogue is the authority — the server picks the member's own branch when
  // nothing is saved — so a different answer replaces the strip, once.
  const railBranchRef = useRef('')
  const railTicketRef = useRef(0)
  useEffect(() => {
    if (!enabled || !memberId) {
      setStandsLoading(false)
      return undefined
    }
    // The member's own pick wins: the catalogue's branch is what the server
    // resolved before a pick, so it must not keep the rail on an old location
    // after the member changes it.
    const code = pickedBranch || catalog?.branch_code || branchCode
    if (!code || railBranchRef.current === code) return undefined
    railBranchRef.current = code
    const ticket = ++railTicketRef.current
    const controller = new AbortController()
    let attempt = 0
    let retryTimer = null
    // A new location must not keep drawing the old one's stands: the facet
    // counts have already moved, so every old stand would filter out and the
    // rail would read "no stands" while its request is still on the way.
    setStands([])
    setStandsLoading(true)

    const load = () => {
      fetch(`/api/exhibition/stands/rail?branch_code=${encodeURIComponent(code)}`, { signal: controller.signal })
        .then((r) => r.json())
        .then((json) => {
          if (ticket !== railTicketRef.current) return
          if (!json?.ok) throw new Error(json?.error || 'Could not load the stands')
          setStands(json.stands || [])
          setStandsLoading(false)
        })
        .catch((e) => {
          if (ticket !== railTicketRef.current || e?.name === 'AbortError') return
          // One quiet retry, then let a later render try this location again
          // rather than leaving the shop without a strip for the visit.
          if (attempt < 1) {
            attempt += 1
            retryTimer = setTimeout(load, 1200)
            return
          }
          railBranchRef.current = ''
          setStandsLoading(false)
        })
    }
    load()

    return () => {
      clearTimeout(retryTimer)
      // This effect runs again when the catalogue answers with the branch the
      // server resolved. That is not a location change: aborting here would
      // kill the request the member's pick just started, and the early return
      // above would never start it again — the rail stayed on the old stands
      // until the member picked a location a second time. Only a different
      // location cancels this one.
      if (railBranchRef.current !== code) controller.abort()
    }
  }, [branchCode, pickedBranch, catalog?.branch_code, enabled, memberId])

  // A saved pickup location that is no longer selling must not strand the
  // shop on an empty catalogue: move to a branch that is open. No saved
  // location is left alone — the server already picked the member's branch, so
  // this must not cost the first visit a second request. The move stays in
  // memory: it is not the member's choice, so it must neither be saved as one
  // nor open the shelf before they pick.
  const availableBranches = catalog?.availableBranches || []
  useEffect(() => {
    if (!branchCode || !availableBranches.length) return
    if (availableBranches.some((b) => b.code === branchCode)) return
    setPickedBranch(availableBranches[0].code)
  }, [availableBranches, branchCode])

  const handleLoadMore = useCallback(async () => {
    if (loadingMore || !hasMore || !memberId) return
    setLoadingMore(true)
    try {
      const next = new URLSearchParams(params)
      next.set('offset', String(products.length))
      const res = await fetch(`/api/exhibition/catalog?${next.toString()}`)
      const json = await res.json().catch(() => null)
      if (json?.ok) {
        setProducts((current) => {
          const seen = new Set(current.map((p) => p.id))
          return [...current, ...(json.products || []).filter((p) => !seen.has(p.id))]
        })
        setHasMore(Boolean(json.has_more))
      }
    } catch {
      // Leave the button in place; the member can try again.
    } finally {
      setLoadingMore(false)
    }
  }, [hasMore, loadingMore, memberId, params, products.length])

  // ── Search suggestions (stands first, then products) ─────────────
  useEffect(() => {
    if (!queryText || queryText.length < 2) {
      setSuggestions([])
      setStandSuggestions([])
      return undefined
    }
    const controller = new AbortController()
    const timer = setTimeout(() => {
      const p = new URLSearchParams({ q: queryText })
      if (branchCode) p.set('branch_code', branchCode)
      fetch(`/api/exhibition/suggestions?${p.toString()}`, { signal: controller.signal })
        .then((r) => r.json())
        .then((json) => {
          if (!json?.ok) return
          setStandSuggestions(json.stands || [])
          setSuggestions(json.products || [])
        })
        .catch(() => {})
    }, SEARCH_DEBOUNCE_MS)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [queryText, branchCode])

  const branchName = availableBranches.find((b) => b.code === branchCode)?.name || catalog?.branch || ''

  return {
    catalog,
    stands,
    standsLoading,
    products,
    total,
    hasMore,
    loading,
    loadingMore,
    error,
    loadMore: handleLoadMore,
    vendorId,
    setVendorId,
    filters,
    facets,
    availableBranches,
    branchCode,
    branchName,
    changeBranch,
    // True once the member picked a location, or already picked one in an
    // earlier visit. The member's own branch alone does not count — the shop
    // asks them to confirm a location before it shows stock.
    hasChosenLocation: choiceMade,
    // The number of products the branch holds, regardless of filters.
    branchTotal: Number(catalog?.branch_total || 0),
  }
}
