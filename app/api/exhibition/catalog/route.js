// app/api/exhibition/catalog/route.js
// Member-facing catalogue for the Coop Exhibition shop.
//
//   GET /api/exhibition/catalog
//     member_id      required unless the session is a member (scope resolves it)
//     branch_code    pickup location; defaults to the member's own open branch
//     q              search: product name, stand name/category/address
//     shelf          shelf key ('fashion', 'food', ...)
//     vendor_id      one stand
//     in_stock=1     only products with stock left
//     offers=1       only discounted products
//     min_price / max_price   on the price the member pays
//     sort           recommended | price-asc | price-desc | discount | name
//     limit / offset pagination (default 24, max 60)
//     ids=1,2,3      fetch exactly these products (the cart's price re-sync)
//
// A page of 24, filtered, sorted and counted by the database. Before this the
// route read every product in the branch (9,148 rows, 3.98MB) on every shop
// load so the browser could filter them; that was ~3.1 seconds.
//
// Two round trips, not five. The season, the member's branch, the selling
// branches, the categories and the stands arrive as one JSON document
// (exhibition_shop_shell), and the page arrives with the other members' stock
// holds embedded in the same read. Server-Timing reports each stage, because
// the first version answered in 1.4s and the stages, not a guess, said why.
//
// The shelf a product belongs on cannot be computed in SQL (it reads a stand's
// whole product set in JavaScript, see lib/exhibitionShelf.js), so it is stored
// on the product by lib/exhibitionShelfKeys.js and filtered here as a column.
// Whether a branch is selling stays in lib/exhibitionBranchAccess.js, applied
// to the participation row the shell returns.
import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabaseServer'
import { resolveMemberScope } from '@/lib/memberScope'
import { vendorShelfLabels } from '@/lib/exhibitionShelf'
import { vendorAbout, vendorDeclared } from '@/lib/exhibitionVendorCategories'
import { describeBranchParticipation } from '@/lib/exhibitionBranchAccess'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const PAGE_DEFAULT = 24
const PAGE_MAX = 60

const PRODUCT_COLS =
  'id, cycle_id, vendor_id, branch_id, category_id, name, sku, unit, vendor_price, price_eff, discount_pct, qty, image_url, vendors:vendor_id(name, code), categories:category_id(name), exhibition_stock_holds(qty, member_id, expires_at)'

// The shell (season, branches, stands) and the facets (shelf counts, price
// bounds, per-stand counts) change when the desk edits the exhibition, not when
// a member scrolls, and one Supabase round trip costs ~200ms. Holding them for
// 20 seconds turns the shop's first request into a single read — the page — on
// every invocation after the first. The browser already caches the whole
// response for 30 seconds (next.config.js), so this does not make the shop any
// staler than it already is.
const SHELL_TTL_MS = 20_000
const shellCache = new Map()
const facetsCache = new Map()

function readCache(cache, key) {
  const hit = cache.get(key)
  if (!hit) return null
  if (Date.now() - hit.at > SHELL_TTL_MS) {
    cache.delete(key)
    return null
  }
  return hit.value
}

function writeCache(cache, key, value, max = 500) {
  if (cache.size >= max) cache.delete(cache.keys().next().value)
  cache.set(key, { value, at: Date.now() })
}

function isMissingTable(error, table) {
  const code = String(error?.code || '')
  if (code === '42P01') return true
  const msg = `${error?.message || ''} ${error?.details || ''}`.toLowerCase()
  return msg.includes(String(table || '').toLowerCase()) && (msg.includes('does not exist') || msg.includes('could not find the table'))
}

// What a member would type to find a stand: its name, what it declared, its
// hall and address.
function vendorHaystack(v) {
  return [v.name, v.category, vendorDeclared(v.name), v.hall, v.address]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
}

function cleanSearch(value) {
  // PostgREST logic syntax lives in commas and brackets; a member's characters
  // must never become query structure.
  return String(value || '')
    .replace(/[%,()*\\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function orderFor(sort) {
  if (sort === 'price-asc') return [['price_eff', true], ['id', true]]
  if (sort === 'price-desc') return [['price_eff', false], ['id', true]]
  if (sort === 'discount') return [['discount_pct', false], ['id', true]]
  return [['name', true], ['id', true]]
}

export async function GET(req) {
  try {
    const startedAt = Date.now()
    const stages = {}
    const mark = (name) => {
      stages[name] = Date.now() - startedAt
    }

    const { searchParams } = new URL(req.url)
    const scope = await resolveMemberScope(req, searchParams.get('member_id'), { allow: ['member', 'admin'] })
    if (!scope.ok) return scope.response
    const memberId = scope.memberId
    if (!memberId) return NextResponse.json({ ok: false, error: 'member_id is required' }, { status: 400 })
    mark('session')

    const supabase = createClient()

    // ── One read: the season, the branches, the stands ─────────────
    const shellKey = `shell:${memberId}`
    let shell = readCache(shellCache, shellKey)
    if (shell) {
      mark('shell:cached')
    } else {
    const shellRes = await supabase.rpc('exhibition_shop_shell', { p_member_id: memberId })
    if (shellRes.error) {
      if (isMissingTable(shellRes.error, 'exhibition')) {
        return NextResponse.json(
          { ok: false, error: 'Coop Exhibition is not set up yet. Run the exhibition migration in Supabase.' },
          { status: 500 }
        )
      }
      if (String(shellRes.error.code || '') === 'PGRST202') {
        return NextResponse.json(
          { ok: false, error: 'The exhibition shop is missing its catalogue function. Run migrations/add-exhibition-shop-shell.sql.' },
          { status: 500 }
        )
      }
      return NextResponse.json({ ok: false, error: shellRes.error.message }, { status: 500 })
    }
    shell = shellRes.data || {}
    writeCache(shellCache, shellKey, shell)
    mark('shell')
    }
    if (shell.member_found === false) return NextResponse.json({ ok: false, error: 'Member not found' }, { status: 404 })

    const cycle = shell.cycle || null
    if (!cycle) {
      return NextResponse.json({ ok: true, open: false, branch: '', availableBranches: [], products: [], total: 0 })
    }
    const cycleId = Number(cycle.id)
    const cycleOpen = !!shell.cycle_open
    const vendors = shell.vendors || []
    const categories = shell.categories || []

    // ── Which pickups can be offered ───────────────────────────────
    // The shell already dropped branches without a sellable product; whether a
    // remaining one is selling right now is the same rule the desk uses.
    const seasonWindow = { opens_at: cycle.starts_at, closes_at: cycle.ends_at }
    const branchRows = shell.branches || []
    const openBranches = branchRows.filter(
      (b) => describeBranchParticipation(b.participation || null, Date.now(), seasonWindow).openForOrders
    )
    const availableBranches = openBranches.map((b) => ({
      code: b.code,
      name: b.name || b.code,
      cycleName: cycle.name || '',
    }))

    const requestedCode = String(searchParams.get('branch_code') || '').trim().toUpperCase()
    const requestedBranch = requestedCode
      ? openBranches.find((b) => String(b.code || '').toUpperCase() === requestedCode)
      : null
    const memberBranchId = Number(shell.member_branch_id) || 0
    const memberBranch = openBranches.find((b) => Number(b.id) === memberBranchId)
    const selectedBranch = requestedBranch || memberBranch || openBranches[0] || null
    const selectedBranchId = Number(selectedBranch?.id) || 0

    // ── One page of products (+ the holds other carts are sitting on) ──
    const limitParam = Math.trunc(Number(searchParams.get('limit') || 0))
    const limit = Math.min(PAGE_MAX, Math.max(1, limitParam || PAGE_DEFAULT))
    const offset = Math.max(0, Math.trunc(Number(searchParams.get('offset') || 0)))
    const sort = String(searchParams.get('sort') || 'recommended')
    const shelf = String(searchParams.get('shelf') || '').trim()
    const vendorId = Math.trunc(Number(searchParams.get('vendor_id') || 0))
    const inStock = searchParams.get('in_stock') === '1'
    const offers = searchParams.get('offers') === '1'
    const minPrice = Math.trunc(Number(searchParams.get('min_price') || 0))
    const maxPrice = Math.trunc(Number(searchParams.get('max_price') || 0))
    const q = cleanSearch(searchParams.get('q'))
    const ids = String(searchParams.get('ids') || '')
      .split(',')
      .map((n) => Math.trunc(Number(n)))
      .filter((n) => n > 0)
      .slice(0, 100)

    let productsQuery = supabase
      .from('exhibition_products')
      .select(PRODUCT_COLS, { count: 'exact' })
      .eq('cycle_id', cycleId)
      .eq('branch_id', selectedBranchId)
      .eq('status', 'active')
      .eq('approval_status', 'approved')

    if (ids.length) {
      // The cart asks for its own lines and nothing else.
      productsQuery = productsQuery.in('id', ids).order('id').limit(ids.length)
    } else {
      if (shelf) productsQuery = productsQuery.eq('shelf_key', shelf)
      if (vendorId > 0) productsQuery = productsQuery.eq('vendor_id', vendorId)
      if (offers) productsQuery = productsQuery.gt('discount_pct', 0)
      if (minPrice > 0) productsQuery = productsQuery.gte('price_eff', minPrice)
      if (maxPrice > 0) productsQuery = productsQuery.lte('price_eff', maxPrice)

      // Search and "in stock" are two independent OR groups; PostgREST takes
      // them as one logic tree so they cannot fight over the `or` parameter.
      const groups = []
      if (q) {
        const needles = `%${q}%`
        const clauses = [`name.ilike.${needles}`]
        const vendorIds = vendors.filter((v) => vendorHaystack(v).includes(q.toLowerCase())).map((v) => Number(v.id))
        if (vendorIds.length) clauses.push(`vendor_id.in.(${vendorIds.join(',')})`)
        const categoryIds = categories
          .filter((c) => String(c.name || '').toLowerCase().includes(q.toLowerCase()))
          .map((c) => Number(c.id))
        if (categoryIds.length) clauses.push(`category_id.in.(${categoryIds.join(',')})`)
        groups.push(`or(${clauses.join(',')})`)
      }
      if (inStock) groups.push('or(qty.is.null,qty.gt.0)')
      if (groups.length) productsQuery = productsQuery.or(groups.length === 1 ? groups[0] : `and(${groups.join(',')})`)

      for (const [col, asc] of orderFor(sort)) {
        productsQuery = productsQuery.order(col, { ascending: asc, nullsFirst: false })
      }
      productsQuery = productsQuery.range(offset, offset + limit - 1)
    }

    // The page and its facets are independent: one read each, at the same time.
    const facetsKey = `facets:${cycleId}:${selectedBranchId}`
    const cachedFacets = selectedBranchId ? readCache(facetsCache, facetsKey) : null
    const [productsRes, facetsRes] = await Promise.all([
      productsQuery,
      cachedFacets
        ? Promise.resolve({ data: cachedFacets })
        : selectedBranchId
          ? supabase.rpc('exhibition_catalog_facets', { p_cycle_id: cycleId, p_branch_id: selectedBranchId })
          : Promise.resolve({ data: null }),
    ])
    if (!cachedFacets && facetsRes?.data) writeCache(facetsCache, facetsKey, facetsRes.data, 50)
    if (productsRes.error) {
      if (isMissingTable(productsRes.error, 'exhibition')) {
        return NextResponse.json(
          { ok: false, error: 'Coop Exhibition is not set up yet. Run the exhibition migration in Supabase.' },
          { status: 500 }
        )
      }
      return NextResponse.json({ ok: false, error: productsRes.error.message }, { status: 500 })
    }
    mark('page')

    const rows = productsRes.data || []
    const total = Number(productsRes.count || 0)
    const facetsRaw = facetsRes?.data || {}
    const now = Date.now()

    const products = rows.map((p) => {
      const listPrice = Number(p.vendor_price || 0)
      const discountPct = Math.min(90, Math.max(0, Math.trunc(Number(p.discount_pct || 0))))
      const price = discountPct > 0 ? Math.max(0, Math.round((listPrice * (100 - discountPct)) / 100)) : listPrice

      // Units another member's cart is holding are not this member's to buy.
      const heldByOthers = (p.exhibition_stock_holds || []).reduce((sum, h) => {
        if (String(h.member_id || '').toUpperCase() === String(memberId).toUpperCase()) return sum
        if (new Date(h.expires_at).getTime() <= now) return sum
        return sum + Number(h.qty || 0)
      }, 0)

      return {
        id: Number(p.id),
        vendor_id: Number(p.vendor_id),
        vendor_name: p.vendors?.name || '',
        category_id: p.category_id ? Number(p.category_id) : null,
        category_name: p.categories?.name || '',
        name: p.name,
        sku: p.sku,
        unit: p.unit,
        price,
        final_price: listPrice,
        discount_pct: discountPct,
        negotiated: false,
        negotiated_note: '',
        qty: p.qty === null ? null : Math.max(0, Number(p.qty) - heldByOthers),
        image_url: p.image_url || '',
      }
    })
    mark('mapped')

    const serverTiming = Object.entries(stages)
      .map(([name, dur]) => `${name};dur=${dur}`)
      .join(', ')

    return NextResponse.json(
      {
        ok: true,
        open: cycleOpen && openBranches.length > 0,
        total,
        branch_total: Number(facetsRaw.total || 0),
        offset,
        limit,
        has_more: offset + products.length < total,
        branch: selectedBranch?.name || '',
        cycle: {
          id: cycleId,
          name: cycle.name || '',
          code: cycle.code || '',
          status: cycle.status || 'draft',
          loan_interest_rate_pct: Number(cycle.loan_interest_rate_pct ?? 13),
          starts_at: cycle.starts_at || null,
          ends_at: cycle.ends_at || null,
        },
        vendors: vendors.map((v) => ({
          id: Number(v.id),
          name: v.name || '',
          code: v.code || '',
          phone: v.phone || '',
          address: v.address || '',
          banner_url: v.banner_url || '',
          stand_number: v.stand_number || '',
          hall: v.hall || '',
          opening_hours: v.opening_hours || '',
          whatsapp: v.whatsapp || '',
          min_order: Number(v.min_order || 0),
          pickup_instructions: v.pickup_instructions || '',
          about: v.about || vendorAbout(v.name),
          category: v.category || vendorDeclared(v.name),
          category_labels: vendorShelfLabels(v),
        })),
        categories: categories.map((c) => ({ id: Number(c.id), name: c.name || '' })),
        products,
        availableBranches,
        facets: {
          shelves: Array.isArray(facetsRaw.shelves) ? facetsRaw.shelves : [],
          price_min: Number(facetsRaw.price_min || 0),
          price_max: Number(facetsRaw.price_max || 0),
          vendors: Array.isArray(facetsRaw.vendors) ? facetsRaw.vendors : [],
        },
      },
      { headers: { 'Server-Timing': serverTiming } }
    )
  } catch (e) {
    return NextResponse.json({ ok: false, error: e.message || 'Failed to load exhibition' }, { status: 500 })
  }
}
