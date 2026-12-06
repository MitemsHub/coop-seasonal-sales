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
// One round trip for the first load: the season, the selling branches, the
// categories and the stands come from a shared cache (see
// lib/exhibitionShopCache.js — Vercel's Data Cache, so a cold instance does
// not pay for them again), and the page arrives with the other members' stock
// holds embedded in the same read. Server-Timing reports each stage, because
// the first version answered in 1.4s and the stages, not a guess, said why.
//
// The shelf a product belongs on cannot be computed in SQL (it reads a stand's
// whole product set in JavaScript, see lib/exhibitionShelf.js), so it is stored
// on the product by lib/exhibitionShelfKeys.js and filtered here as a column.
// Whether a branch is selling stays in lib/exhibitionBranchAccess.js, applied
// to the participation row the shell returns.
import { NextResponse, after } from 'next/server'
import { createClient } from '@/lib/supabaseServer'
import { resolveMemberScope } from '@/lib/memberScope'
import { vendorAbout, vendorDeclared } from '@/lib/exhibitionVendorCategories'
import { describeBranchParticipation } from '@/lib/exhibitionBranchAccess'
import { getShopShell, getShopFacets } from '@/lib/exhibitionShopCache'
import { repairUnshelvedVendors } from '@/lib/exhibitionShelfRepair'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const PAGE_DEFAULT = 24
const PAGE_MAX = 60

const PRODUCT_COLS =
  'id, cycle_id, vendor_id, branch_id, category_id, name, sku, unit, vendor_price, price_eff, discount_pct, qty, image_url, vendors:vendor_id(name, code), categories:category_id(name), exhibition_stock_holds(qty, member_id, expires_at)'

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

// A stand's one-line pitch, for the rail card. The full about, the pickup
// instructions and the opening hours belong to the stand's own page and are
// read there (GET /api/exhibition/stand-detail), so they are not repeated in
// this list 117 times on every page.
function aboutLine(v) {
  const line = String(v.about || '').trim() || vendorAbout(v.name)
  return line.length > 110 ? `${line.slice(0, 109).trimEnd()}…` : line
}

// One stand as the grid and the featured rail draw it.
function vendorForList(v) {
  return {
    id: Number(v.id),
    name: v.name || '',
    category: v.category || vendorDeclared(v.name),
    hall: v.hall || '',
    address: v.address || '',
    stand_number: v.stand_number || '',
    banner_url: v.banner_url || '',
    about_line: aboutLine(v),
  }
}

function orderFor(sort) {
  if (sort === 'price-asc') return [['price_eff', true], ['id', true]]
  if (sort === 'price-desc') return [['price_eff', false], ['id', true]]
  if (sort === 'discount') return [['discount_pct', false], ['id', true]]
  return [['name', true], ['id', true]]
}

// The member's own branch is already in their signed session, so the usual
// case costs no read at all. Staff sessions carry no member identity, and an
// older token may predate the branch claim; those look the member up.
async function memberBranchFor(supabase, scope) {
  const claimBranch = Number(scope.claims?.branch_id || 0)
  if (scope.role === 'member' && claimBranch) return { branchId: claimBranch, found: true }
  if (!scope.memberId) return { branchId: claimBranch, found: true }

  const { data, error } = await supabase
    .from('members')
    .select('branch_id')
    .eq('member_id', scope.memberId)
    .maybeSingle()
  if (error) return { branchId: claimBranch, found: true }
  if (!data) return { branchId: claimBranch, found: false }
  return { branchId: Number(data.branch_id) || claimBranch, found: true }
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

    // ── The season, the branches, the stands (shared, not per instance) ──
    const shellRes = await getShopShell()
    if (!shellRes.ok) {
      if (isMissingTable(shellRes.error, 'exhibition')) {
        return NextResponse.json(
          { ok: false, error: 'Coop Exhibition is not set up yet. Run the exhibition migration in Supabase.' },
          { status: 500 }
        )
      }
      if (String(shellRes.error.code || '') === 'PGRST202') {
        return NextResponse.json(
          { ok: false, error: 'The exhibition shop is missing its catalogue function. Run migrations/add-exhibition-shop-shell-global.sql.' },
          { status: 500 }
        )
      }
      return NextResponse.json({ ok: false, error: shellRes.error.message }, { status: 500 })
    }
    const shell = shellRes.shell || {}
    mark(`shell-${shellRes.source}`)

    const cycle = shell.cycle || null
    if (!cycle) {
      return NextResponse.json({ ok: true, open: false, branch: '', availableBranches: [], products: [], total: 0 })
    }
    const cycleId = Number(cycle.id)
    const cycleOpen = !!shell.cycle_open
    const vendors = shell.vendors || []
    const categories = shell.categories || []

    // ── Which pickup can be offered ────────────────────────────────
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

    const memberBranch = await memberBranchFor(supabase, scope)
    if (!memberBranch.found) return NextResponse.json({ ok: false, error: 'Member not found' }, { status: 404 })

    const requestedCode = String(searchParams.get('branch_code') || '').trim().toUpperCase()
    const requestedBranch = requestedCode
      ? openBranches.find((b) => String(b.code || '').toUpperCase() === requestedCode)
      : null
    const ownBranch = openBranches.find((b) => Number(b.id) === Number(memberBranch.branchId))
    const selectedBranch = requestedBranch || ownBranch || openBranches[0] || null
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
      if (inStock) groups.push('or(qty.is.null,qty.gt(0))')
      if (groups.length) productsQuery = productsQuery.or(groups.length === 1 ? groups[0] : `and(${groups.join(',')})`)

      for (const [col, asc] of orderFor(sort)) {
        productsQuery = productsQuery.order(col, { ascending: asc, nullsFirst: false })
      }
      productsQuery = productsQuery.range(offset, offset + limit - 1)
    }

    // The page and its facets are independent: one read each, at the same time.
    const facetsPromise = selectedBranchId
      ? getShopFacets(cycleId, selectedBranchId)
      : Promise.resolve({ ok: true, facets: null, source: 'none' })
    const [productsRes, facetsRes] = await Promise.all([productsQuery, facetsPromise])
    if (productsRes.error) {
      if (isMissingTable(productsRes.error, 'exhibition')) {
        return NextResponse.json(
          { ok: false, error: 'Coop Exhibition is not set up yet. Run the exhibition migration in Supabase.' },
          { status: 500 }
        )
      }
      return NextResponse.json({ ok: false, error: productsRes.error.message }, { status: 500 })
    }
    mark(`facets-${facetsRes.source}`)
    mark('page')

    const rows = productsRes.data || []
    const total = Number(productsRes.count || 0)
    const facetsRaw = (facetsRes.ok && facetsRes.facets) || {}

    // Stands with a product at this pickup location. The rail already hides the
    // rest (their count is 0), so they need not be on the wire; when the facet
    // read fails, every stand is kept rather than an empty rail.
    const sellingVendorIds = new Set(
      (Array.isArray(facetsRaw.vendors) ? facetsRaw.vendors : [])
        .map((v) => Number(v.id))
        .filter((id) => id > 0)
    )

    // A product that reached the table without going through the product,
    // import or approval route (a direct insert, a script) has no shelf and so
    // no pill. The facet read reports those stands; repair them once this
    // response is out, so the next visit has them placed and the shelf counts
    // add up again — no operator step.
    if (Number(facetsRaw.unshelved || 0) > 0) {
      const unshelvedVendors = Array.isArray(facetsRaw.unshelved_vendors) ? facetsRaw.unshelved_vendors : []
      try {
        after(() => repairUnshelvedVendors(unshelvedVendors))
      } catch {
        // `after` needs a request scope; outside one the shelf is repaired by
        // the next request that has it.
      }
    }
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
        // Only what the grid and the rail draw. The full stand record (about,
        // hours, pickup instructions, phone, WhatsApp, minimum order) is read
        // by the stand page when it opens, like product-detail, instead of
        // riding on all the stands in every catalogue page (~47KB of the
        // ~61KB response). The shelf labels are derived from `category` by the
        // same lib/exhibitionShelf function on both sides, so they are not
        // repeated here either. A page after the first carries no stands at
        // all: the hook keeps the ones it already has, and infinite scroll
        // should not re-download the rail on every page.
        vendors:
          offset > 0
            ? []
            : (sellingVendorIds.size ? vendors.filter((v) => sellingVendorIds.has(Number(v.id))) : vendors).map(vendorForList),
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
