// app/api/exhibition/catalog/route.js
// Member-facing catalog for the Coop Exhibition shop.
//   GET /api/exhibition/catalog — the signed-in member's catalog (an admin may
//   pass ?member_id= for another member). The member comes from the session.
// Returns the exhibition catalog: active cycle, vendors, categories and
// active products.  The exhibition is GLOBALLY visible — any member can
// browse and shop from any open exhibition.  The cycle's branch is the
// delivery/pickup location, not a visibility filter.
// Each product carries:
//   - final_price  = vendor_price (the list price, struck through on sale)
//   - price        = the price THIS member pays (approved discount applied)
//   - discount_pct = the product's approved percentage discount (0 when none)
//   - negotiated   = true when a per-member price overrides the catalog
// When no cycle is active, returns { ok: true, open: false } so the shop
// can show the shared closed-module panel.
import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabaseServer'
import { resolveMemberScope } from '@/lib/memberScope'
import { cleanProductImages } from '@/lib/exhibitionProductImages'
import { vendorShelfLabels } from '@/lib/exhibitionShelf'
import { vendorAbout, vendorDeclared } from '@/lib/exhibitionVendorCategories'
import { loadBranchAccess } from '@/lib/exhibitionBranchAccess'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

function isMissingTable(error, table) {
  const code = String(error?.code || '')
  if (code === '42P01') return true
  const msg = `${error?.message || ''} ${error?.details || ''}`.toLowerCase()
  return msg.includes(String(table || '').toLowerCase()) && (msg.includes('does not exist') || msg.includes('could not find the table'))
}

// ── Cycle catalogue ──────────────────────────────────────────────────
// Why this is not cached: on Vercel every server instance has its own memory,
// so an approval handled by one instance cannot clear another's cache and
// freshly approved products stay hidden for up to the TTL. Correctness wins —
// three indexed queries per request is the honest price of an always-current
// shop.

const PRODUCT_COLS =
  'id, cycle_id, vendor_id, branch_id, category_id, name, sku, unit, vendor_price, qty, image_url, status, vendors:vendor_id(name, code), categories:category_id(name)'

// description and discount_pct arrive with their own migrations. Try the full
// read first, then drop whichever column the database has not got yet, so a
// deploy ahead of the SQL cannot empty the shop for every member.
//
// PostgREST caps a response at its max-rows setting (1,000 by default), so the
// read pages through 1,000-row windows: a market with more than 1,000 approved
// products must show all of them, not stop at the cap.
const PAGE = 1000

// One Supabase round trip costs roughly 0.6s from the app's region, so ten
// 1,000-row pages fetched one after another took over five seconds before a
// single product reached the member. Ask the first page for the exact count,
// then fetch every remaining page together: two round trips, not eleven.
async function loadProducts(supabase, cycleId) {
  let lastError = null
  for (const extra of [
    ', description, discount_pct, image_urls',
    ', description, image_urls',
    ', description, discount_pct',
    ', description',
    '',
  ]) {
    const page = (from) =>
      supabase
        .from('exhibition_products')
        .select(PRODUCT_COLS + extra, { count: 'exact' })
        .eq('cycle_id', cycleId)
        .eq('status', 'active')
        .eq('approval_status', 'approved')
        .order('name')
        .order('id')
        .range(from, from + PAGE - 1)

    const first = await page(0)
    if (first.error) {
      lastError = first.error
      if (!/description|discount_pct|image_urls|schema cache/i.test(String(first.error.message || ''))) break
      continue
    }

    const rows = [...(first.data || [])]
    const pageCount = Math.ceil(Number(first.count || 0) / PAGE)
    if (pageCount > 1) {
      const rest = await Promise.all(Array.from({ length: pageCount - 1 }, (_, i) => page((i + 1) * PAGE)))
      const failed = rest.find((r) => r.error)
      if (failed) {
        lastError = failed.error
        if (!/description|discount_pct|image_urls|schema cache/i.test(String(failed.error.message || ''))) break
        continue
      }
      for (const r of rest) rows.push(...(r.data || []))
    }
    return { data: rows, error: null }
  }
  return { data: null, error: lastError }
}

// `about` and `category` arrive with migrations/add-exhibition-vendor-about.sql.
// Until that runs the shop still needs its stands, so the read drops the two
// columns and the written profile copy in lib/exhibitionVendorCategories.js
// fills in below — no deploy waits on SQL.
const VENDOR_COLS =
  'id, name, code, phone, address, banner_url, stand_number, hall, opening_hours, whatsapp, min_order, pickup_instructions'

async function loadVendors(supabase, cycleId) {
  const query = (cols) =>
    supabase
      .from('exhibition_vendors')
      .select(cols)
      .eq('cycle_id', cycleId)
      .eq('status', 'active')
      .order('name')

  const full = await query(`${VENDOR_COLS}, about, category`)
  if (!full.error) return full
  return query(VENDOR_COLS)
}

// A warm instance answers many members of the same branch in the same minute,
// and the catalogue reads are the expensive part (two waves plus ~600KB of
// rows). Keep the season's rows for 20 seconds: a newly approved product shows
// up within that, and every other page load skips the reads entirely. Branch
// participation and the member's own numbers are never cached here.
const CATALOG_TTL_MS = 20_000
const catalogCache = globalThis.__exhibitionCatalogCache || (globalThis.__exhibitionCatalogCache = new Map())

async function loadCatalogCached(supabase, cycleId) {
  const hit = catalogCache.get(cycleId)
  if (hit && Date.now() - hit.at < CATALOG_TTL_MS) return hit.core
  const core = await loadCatalogCore(supabase, cycleId)
  if (!core.productsRes.error) {
    if (catalogCache.size > 8) catalogCache.clear()
    catalogCache.set(cycleId, { at: Date.now(), core })
  }
  return core
}

async function loadCatalogCore(supabase, cycleId) {
  const [vendorsRes, categoriesRes, productsRes] = await Promise.all([
    loadVendors(supabase, cycleId),
    supabase
      .from('exhibition_categories')
      .select('id, name')
      .eq('cycle_id', cycleId)
      .order('sort_order', { ascending: true })
      .order('name', { ascending: true }),
    loadProducts(supabase, cycleId),
  ])

  return { vendorsRes, categoriesRes, productsRes }
}


export async function GET(req) {
  try {
    const { searchParams } = new URL(req.url)
    const scope = await resolveMemberScope(req, searchParams.get('member_id'), { allow: ['member', 'admin'] })
    if (!scope.ok) return scope.response
    const memberId = scope.memberId
    if (!memberId) return NextResponse.json({ ok: false, error: 'member_id is required' }, { status: 400 })

    const supabase = createClient()

    // Member lookup — still needed for negotiated prices and member info,
    // but no longer used to filter which exhibitions are visible.
    // These three reads do not depend on each other and each costs a round
    // trip, so they go out together instead of one after another.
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
    const member = memberRes.data
    const mErr = memberRes.error
    if (mErr) {
      if (isMissingTable(mErr, 'exhibition')) {
        return NextResponse.json(
          { ok: false, error: 'Coop Exhibition is not set up yet. Run the exhibition migration in Supabase.' },
          { status: 500 }
        )
      }
      return NextResponse.json({ ok: false, error: mErr.message }, { status: 500 })
    }
    if (!member) return NextResponse.json({ ok: false, error: 'Member not found' }, { status: 404 })

    // The season is org-wide (one cycle for every branch, like Food/RAM).
    // The branch decides which market's goods the member browses and collects.
    const branchCodeFilter = String(searchParams.get('branch_code') || '').trim().toUpperCase()

    // ── The active season ────────────────────────────────────────
    // "Live" = status 'active' AND its date window is open (auto-closes when
    // ends_at passes, even without admin action).
    const activeRows = activeRes.data

    // Fallback to the latest cycle (any status) so the UI can still show
    // draft/closed season info (e.g. "opens on …").
    const latest = latestRes.data

    // The season is open by STATUS; the dates belong to each branch's window.
    // A cycle whose global window has passed can still serve a branch that is
    // scheduled later (Lagos after Abuja) — branch participation decides.
    const activeCycle = (activeRows || [])[0] || null
    const cycle = activeCycle || latest
    if (!cycle) {
      return NextResponse.json({ ok: true, open: false, branch: '', availableBranches: [] })
    }

    const cycleOpen = !!activeCycle
    const cycleId = Number(cycle.id)

    const { vendorsRes, categoriesRes, productsRes } = await loadCatalogCached(supabase, cycleId)

    if (productsRes.error && isMissingTable(productsRes.error, 'exhibition')) {
      return NextResponse.json(
        { ok: false, error: 'Coop Exhibition is not set up yet. Run the exhibition migration in Supabase.' },
        { status: 500 }
      )
    }
    if (productsRes.error) return NextResponse.json({ ok: false, error: productsRes.error.message }, { status: 500 })

    // Only the selected branch's market is browsable. Every branch has its own
    // vendors and stock, but they all belong to the one season.
    const allProducts = productsRes.data || []
    const branchIdsInCycle = [...new Set(allProducts.map((p) => Number(p.branch_id)).filter((n) => Number.isFinite(n) && n > 0))]
    // The branch names and the season's participation rows are independent
    // reads — fetch them at the same time.
    const [branchRowsRes, branchAccess] = await Promise.all([
      branchIdsInCycle.length
        ? supabase.from('branches').select('id, code, name').in('id', branchIdsInCycle)
        : Promise.resolve({ data: [] }),
      loadBranchAccess(supabase, cycle),
    ])
    const branchRows = branchRowsRes.data
    const branchById = new Map((branchRows || []).map((b) => [Number(b.id), b]))

    // A branch also has to be participating and selling in this season. A
    // finished location keeps its goods and history, but must not appear in
    // the member's pickup list while it winds down or is closed.
    const openBranchIds = branchIdsInCycle.filter((bid) => branchAccess(bid).openForOrders)
    const availableBranches = openBranchIds
      .map((bid) => branchById.get(bid))
      .filter(Boolean)
      .map((b) => ({ code: b.code, name: b.name || b.code, cycleName: cycle.name || '' }))

    // A branch is only offered when it actually has approved goods and is
    // still taking orders. A member whose own branch (or a stale saved pickup
    // location) has closed must still see the stands that are open, instead
    // of an empty catalogue.
    const requestedBranch = branchCodeFilter
      ? (branchRows || []).find(
          (b) =>
            String(b.code || '').toUpperCase() === branchCodeFilter && openBranchIds.includes(Number(b.id))
        )
      : null
    const memberBranchId = Number(member.branch_id) || 0
    const selectedBranchId =
      Number(requestedBranch?.id) ||
      (openBranchIds.includes(memberBranchId) ? memberBranchId : 0) ||
      openBranchIds[0] ||
      0
    const selectedBranch = branchById.get(selectedBranchId) || null
    const products = allProducts.filter((p) => Number(p.branch_id) === selectedBranchId)
    // Units other members are holding in their carts are not for sale. The
    // catalogue advertises what is actually left, not the raw shelf count.
    //
    // This used to pass every product id to `.in()` — 9,148 of them for Abuja —
    // which PostgREST rejects with 431 "Request Header Fields Too Large". The
    // read failed silently, so a big branch's held stock was ignored and a
    // member could buy what another cart was already holding. Ask by branch
    // instead: one small, exact query.
    const { data: holdRows } = selectedBranchId
      ? await supabase
          .from('exhibition_stock_holds')
          .select('product_id, qty, products:product_id!inner(cycle_id, branch_id)')
          .eq('products.cycle_id', cycleId)
          .eq('products.branch_id', selectedBranchId)
          .gt('expires_at', new Date().toISOString())
          .neq('member_id', memberId)
      : { data: [] }
    const heldByOthers = new Map()
    for (const h of holdRows || []) {
      const pid = Number(h.product_id)
      heldByOthers.set(pid, (heldByOthers.get(pid) || 0) + Number(h.qty || 0))
    }

    const catalogProducts = products.map((p) => {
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
        description: p.description || '',
        sku: p.sku,
        unit: p.unit,
        price,
        final_price: listPrice,
        discount_pct: discountPct,
        negotiated: false,
        negotiated_note: '',
        qty: p.qty === null ? null : Math.max(0, Number(p.qty) - (heldByOthers.get(Number(p.id)) || 0)),
        image_url: p.image_url || '',
        // Ordered photos for the carousel; the first entry is the cover.
        images: cleanProductImages([...(Array.isArray(p.image_urls) ? p.image_urls : []), p.image_url]),
      }
    })

    // Optional window for very large catalogues. The default stays the full
    // list so existing clients keep working unchanged.
    const limitParam = Math.trunc(Number(searchParams.get('limit') || 0))
    const offsetParam = Math.max(0, Math.trunc(Number(searchParams.get('offset') || 0)))
    const total = catalogProducts.length
    const paged = limitParam > 0
      ? catalogProducts.slice(offsetParam, offsetParam + limitParam)
      : catalogProducts

    return NextResponse.json({
      ok: true,
      open: cycleOpen && openBranchIds.length > 0,
      total,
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
      vendors: (vendorsRes.data || []).map((v) => ({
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
        // The stand's written pitch and what it declared it sells. The local
        // copy is the fallback until the vendor (or an admin) edits the row.
        about: v.about || vendorAbout(v.name),
        category: v.category || vendorDeclared(v.name),
        category_labels: vendorShelfLabels(v),
      })),
      categories: (categoriesRes.data || []).map((c) => ({ id: Number(c.id), name: c.name || '' })),
      products: paged,
      availableBranches,
    })
  } catch (e) {
    return NextResponse.json({ ok: false, error: e.message || 'Failed to load exhibition' }, { status: 500 })
  }
}
