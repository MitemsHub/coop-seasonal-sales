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
// route read every product in the branch (9,148 rows, 6.6MB) on every shop
// load so the browser could filter them; that was 8–12 seconds.
//
// The shelf a product belongs on cannot be computed in SQL (it reads a stand's
// whole product set in JavaScript, see lib/exhibitionShelf.js), so it is stored
// on the product by lib/exhibitionShelfKeys.js and filtered here as a column.
import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabaseServer'
import { resolveMemberScope } from '@/lib/memberScope'
import { vendorShelfLabels } from '@/lib/exhibitionShelf'
import { vendorAbout, vendorDeclared } from '@/lib/exhibitionVendorCategories'
import { loadBranchAccess } from '@/lib/exhibitionBranchAccess'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const PAGE_DEFAULT = 24
const PAGE_MAX = 60

const PRODUCT_COLS =
  'id, cycle_id, vendor_id, branch_id, category_id, name, sku, unit, vendor_price, price_eff, discount_pct, qty, image_url, vendors:vendor_id(name, code), categories:category_id(name)'

const VENDOR_COLS =
  'id, name, code, phone, address, banner_url, stand_number, hall, opening_hours, whatsapp, min_order, pickup_instructions'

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
    const { searchParams } = new URL(req.url)
    const scope = await resolveMemberScope(req, searchParams.get('member_id'), { allow: ['member', 'admin'] })
    if (!scope.ok) return scope.response
    const memberId = scope.memberId
    if (!memberId) return NextResponse.json({ ok: false, error: 'member_id is required' }, { status: 400 })

    const supabase = createClient()
    // Stage timings, returned as Server-Timing so "why is it not one second"
    // is answered by the deployed function rather than guessed at.
    const startedAt = Date.now()
    const stages = {}
    const mark = (name) => {
      stages[name] = Date.now() - startedAt
    }
    const cycleCols = 'id, name, code, status, starts_at, ends_at, loan_interest_rate_pct'
    const [memberRes, activeRes, latestRes] = await Promise.all([
      supabase
        .from('members')
        .select('member_id, full_name, branch_id, branches:branch_id(code, name)')
        .eq('member_id', memberId)
        .maybeSingle(),
      supabase.from('exhibition_cycles').select(cycleCols).eq('status', 'active').order('created_at', { ascending: false }).limit(2),
      supabase.from('exhibition_cycles').select(cycleCols).order('created_at', { ascending: false }).maybeSingle(),
    ])

    if (memberRes.error) {
      if (isMissingTable(memberRes.error, 'exhibition')) {
        return NextResponse.json(
          { ok: false, error: 'Coop Exhibition is not set up yet. Run the exhibition migration in Supabase.' },
          { status: 500 }
        )
      }
      return NextResponse.json({ ok: false, error: memberRes.error.message }, { status: 500 })
    }
    const member = memberRes.data
    if (!member) return NextResponse.json({ ok: false, error: 'Member not found' }, { status: 404 })

    const activeRows = activeRes.data
    const latest = latestRes.data
    const activeCycle = (activeRows || [])[0] || null
    const cycle = activeCycle || latest
    if (!cycle) return NextResponse.json({ ok: true, open: false, branch: '', availableBranches: [], products: [], total: 0 })

    const cycleOpen = !!activeCycle
    const cycleId = Number(cycle.id)

    // ── The season's stands and categories ─────────────────────────
    const vendorsQuery = (cols) =>
      supabase.from('exhibition_vendors').select(cols).eq('cycle_id', cycleId).eq('status', 'active').order('name')
    const [vendorsFull, categoriesRes, branchAccess] = await Promise.all([
      vendorsQuery(`${VENDOR_COLS}, about, category, branch_id`).then((r) =>
        r.error ? vendorsQuery(`${VENDOR_COLS}, branch_id`) : r
      ),
      supabase
        .from('exhibition_categories')
        .select('id, name')
        .eq('cycle_id', cycleId)
        .order('sort_order', { ascending: true })
        .order('name', { ascending: true }),
      loadBranchAccess(supabase, cycle),
    ])
    const vendors = vendorsFull.data || []
    const categories = categoriesRes.data || []
    mark('shell')

    // ── Which pickups can be offered ───────────────────────────────
    // A branch is offered when it is taking orders in this season AND really
    // has a sellable product. Two cheap counts per branch instead of reading
    // the whole market to find out.
    const branchIds = [...new Set(vendors.map((v) => Number(v.branch_id)).filter((n) => Number.isFinite(n) && n > 0))]
    const candidateIds = branchIds.filter((id) => branchAccess(id).openForOrders)
    const [branchRowsRes, sellableRows] = await Promise.all([
      candidateIds.length
        ? supabase.from('branches').select('id, code, name').in('id', candidateIds)
        : Promise.resolve({ data: [] }),
      Promise.all(
        candidateIds.map(async (id) => {
          const { count } = await supabase
            .from('exhibition_products')
            .select('id', { count: 'exact', head: true })
            .eq('cycle_id', cycleId)
            .eq('branch_id', id)
            .eq('status', 'active')
            .eq('approval_status', 'approved')
          return { id, count: count || 0 }
        })
      ),
    ])
    mark('branches')
    const branchRows = branchRowsRes.data || []
    const branchById = new Map(branchRows.map((b) => [Number(b.id), b]))
    const openBranchIds = sellableRows.filter((s) => s.count > 0).map((s) => s.id)
    const availableBranches = openBranchIds
      .map((id) => branchById.get(id))
      .filter(Boolean)
      .map((b) => ({ code: b.code, name: b.name || b.code, cycleName: cycle.name || '' }))

    const requestedCode = String(searchParams.get('branch_code') || '').trim().toUpperCase()
    const requestedBranch = requestedCode
      ? branchRows.find((b) => String(b.code || '').toUpperCase() === requestedCode && openBranchIds.includes(Number(b.id)))
      : null
    const memberBranchId = Number(member.branch_id) || 0
    const selectedBranchId =
      Number(requestedBranch?.id) ||
      (openBranchIds.includes(memberBranchId) ? memberBranchId : 0) ||
      openBranchIds[0] ||
      0
    const selectedBranch = branchById.get(selectedBranchId) || null

    // ── One page of products ───────────────────────────────────────
    const productsFor = (selected) => {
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

      let query = supabase
        .from('exhibition_products')
        .select(PRODUCT_COLS, { count: 'exact' })
        .eq('cycle_id', cycleId)
        .eq('branch_id', selected)
        .eq('status', 'active')
        .eq('approval_status', 'approved')

      if (ids.length) {
        // The cart asks for its own lines and nothing else.
        return query.in('id', ids).order('id').limit(ids.length)
      }

      if (shelf) query = query.eq('shelf_key', shelf)
      if (vendorId > 0) query = query.eq('vendor_id', vendorId)
      if (offers) query = query.gt('discount_pct', 0)
      if (minPrice > 0) query = query.gte('price_eff', minPrice)
      if (maxPrice > 0) query = query.lte('price_eff', maxPrice)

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
      if (groups.length) query = query.or(groups.length === 1 ? groups[0] : `and(${groups.join(',')})`)

      for (const [col, asc] of orderFor(sort)) {
        query = query.order(col, { ascending: asc, nullsFirst: false })
      }
      return query.range(offset, offset + limit - 1)
    }

    // The page and its facets are independent: one round trip each, at the
    // same time.
    const [productsRes, facetsRes] = await Promise.all([
      productsFor(selectedBranchId),
      selectedBranchId
        ? supabase.rpc('exhibition_catalog_facets', { p_cycle_id: cycleId, p_branch_id: selectedBranchId })
        : Promise.resolve({ data: null }),
    ])
    if (productsRes.error) {
      if (isMissingTable(productsRes.error, 'exhibition')) {
        return NextResponse.json(
          { ok: false, error: 'Coop Exhibition is not set up yet. Run the exhibition migration in Supabase.' },
          { status: 500 }
        )
      }
      return NextResponse.json({ ok: false, error: productsRes.error.message }, { status: 500 })
    }

    const rows = productsRes.data || []
    const total = Number(productsRes.count || 0)
    const offset = Math.max(0, Math.trunc(Number(searchParams.get('offset') || 0)))
    const limit = Math.min(PAGE_MAX, Math.max(1, Math.trunc(Number(searchParams.get('limit') || 0)) || PAGE_DEFAULT))

    // ── Facets for the filter bar (shelf counts, price bounds, stands) ──
    const facetsRaw = facetsRes?.data || {}
    mark('page')

    // ── Units held by other carts are not for sale ────────────────
    // Only this page's ids now, so the query string stays small (the old
    // 9,148-id `.in()` was rejected with 431 and silently ignored).
    const pageIds = rows.map((p) => p.id)
    const { data: holdRows } = pageIds.length
      ? await supabase
          .from('exhibition_stock_holds')
          .select('product_id, qty')
          .in('product_id', pageIds)
          .gt('expires_at', new Date().toISOString())
          .neq('member_id', memberId)
      : { data: [] }
    mark('holds')
    const heldByOthers = new Map()
    for (const h of holdRows || []) {
      const pid = Number(h.product_id)
      heldByOthers.set(pid, (heldByOthers.get(pid) || 0) + Number(h.qty || 0))
    }

    const products = rows.map((p) => {
      const listPrice = Number(p.vendor_price || 0)
      const discountPct = Math.min(90, Math.max(0, Math.trunc(Number(p.discount_pct || 0))))
      const price = discountPct > 0 ? Math.max(0, Math.round((listPrice * (100 - discountPct)) / 100)) : listPrice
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
        qty: p.qty === null ? null : Math.max(0, Number(p.qty) - (heldByOthers.get(Number(p.id)) || 0)),
        image_url: p.image_url || '',
      }
    })

    const serverTiming = Object.entries(stages)
      .map(([name, dur]) => `${name};dur=${dur}`)
      .join(', ')
    const body = {
      ok: true,
      open: cycleOpen && openBranchIds.length > 0,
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
    }
    return NextResponse.json(body, { headers: { 'Server-Timing': serverTiming } })
  } catch (e) {
    return NextResponse.json({ ok: false, error: e.message || 'Failed to load exhibition' }, { status: 500 })
  }
}
