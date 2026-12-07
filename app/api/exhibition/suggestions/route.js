// app/api/exhibition/suggestions/route.js
//   GET /api/exhibition/suggestions?q=&branch_code=
// The search box's dropdown: the stands that match, then the products. The
// shop used to build this from the whole catalogue in the browser; with the
// catalogue paged, the server answers it with a handful of rows.
import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabaseServer'
import { validateSession } from '@/lib/validation'
import { vendorDeclared } from '@/lib/exhibitionVendorCategories'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

function clean(value) {
  return String(value || '')
    .replace(/[%,()*\\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export async function GET(request) {
  const session = await validateSession(request)
  if (!session.valid) return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 })

  const { searchParams } = new URL(request.url)
  const q = clean(searchParams.get('q'))
  if (q.length < 2) return NextResponse.json({ ok: true, products: [], stands: [] })

  try {
    const supabase = createClient()
    const { data: cycle } = await supabase
      .from('exhibition_cycles')
      .select('id')
      .eq('status', 'active')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    if (!cycle) return NextResponse.json({ ok: true, products: [], stands: [] })

    const cycleId = Number(cycle.id)

    // Branch: the one the shop is showing, else the member's own.
    const requested = String(searchParams.get('branch_code') || '').trim().toUpperCase()
    const { data: vendorBranches } = await supabase
      .from('exhibition_vendors')
      .select('branch_id')
      .eq('cycle_id', cycleId)
      .eq('status', 'active')
    const branchIds = [...new Set((vendorBranches || []).map((v) => Number(v.branch_id)).filter(Boolean))]
    let branchId = 0
    if (requested && branchIds.length) {
      // `code` has to be read here: without it every branch compared as
      // undefined and the request fell through to branchIds[0], so a Lagos
      // search was answered with Abuja stands and Abuja stock.
      const { data: match } = await supabase.from('branches').select('id, code').in('id', branchIds)
      branchId = Number((match || []).find((b) => String(b.code || '').toUpperCase() === requested)?.id) || 0
    }
    if (!branchId) branchId = branchIds[0] || 0

    const needle = `%${q}%`

    // A stand's listings live in its own pickup location. Suggesting a stand
    // from another branch opened its page against this branch's grid, which
    // then read "This vendor hasn't listed products yet" for a stand that has
    // hundreds — so the stands follow the same branch as the products.
    let standsQuery = supabase
      .from('exhibition_vendors')
      .select('id, name, category, hall, address, banner_url')
      .eq('cycle_id', cycleId)
      .eq('status', 'active')
      .or(`name.ilike.${needle},category.ilike.${needle},hall.ilike.${needle},address.ilike.${needle}`)
      .limit(3)
    if (branchId) standsQuery = standsQuery.eq('branch_id', branchId)

    const [standsRes, productsRes] = await Promise.all([
      standsQuery,
      branchId
        ? supabase
            .from('exhibition_products')
            .select('id, name, price_eff, vendor_price, discount_pct, image_url, vendor_id, vendors:vendor_id(name)')
            .eq('cycle_id', cycleId)
            .eq('branch_id', branchId)
            .eq('status', 'active')
            .eq('approval_status', 'approved')
            .ilike('name', needle)
            .order('name')
            .limit(6)
        : Promise.resolve({ data: [] }),
    ])

    const stands = (standsRes.data || []).map((v) => ({
      id: Number(v.id),
      name: v.name || '',
      about: v.category || vendorDeclared(v.name) || '',
      hall: v.hall || '',
      address: v.address || '',
      banner_url: v.banner_url || '',
    }))
    const products = (productsRes.data || []).map((p) => ({
      id: Number(p.id),
      name: p.name,
      price: Number(p.price_eff ?? p.vendor_price ?? 0),
      final_price: Number(p.vendor_price || 0),
      discount_pct: Math.max(0, Number(p.discount_pct || 0)),
      image_url: p.image_url || '',
      vendor_id: Number(p.vendor_id),
      vendor_name: p.vendors?.name || '',
    }))

    return NextResponse.json({ ok: true, stands, products })
  } catch (e) {
    return NextResponse.json({ ok: false, error: e.message || 'Search failed' }, { status: 500 })
  }
}
