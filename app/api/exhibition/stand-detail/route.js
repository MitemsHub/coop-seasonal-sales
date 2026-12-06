// app/api/exhibition/stand-detail/route.js
//   GET /api/exhibition/stand-detail?id=NNN
// The full record for one stand — its about, opening hours, pickup
// instructions, phone, WhatsApp and minimum order — read when its page opens.
//
// The catalogue list carries only what the grid and the featured rail draw
// (name, banner, stand number, hall, address, the shelves it sells, a one-line
// pitch). The rest was ~47KB of the ~61KB catalogue response, repeated for all
// 117 stands on every page.
import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabaseServer'
import { validateSession } from '@/lib/validation'
import { vendorAbout, vendorDeclared } from '@/lib/exhibitionVendorCategories'
import { vendorShelfLabels } from '@/lib/exhibitionShelf'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET(request) {
  // Shop content, not public data: a signed-in member or admin only.
  const session = await validateSession(request)
  if (!session.valid) return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 })

  const id = Math.trunc(Number(new URL(request.url).searchParams.get('id') || 0))
  if (!(id > 0)) return NextResponse.json({ ok: false, error: 'id is required' }, { status: 400 })

  try {
    const supabase = createClient()
    const { data, error } = await supabase
      .from('exhibition_vendors')
      .select(
        'id, name, code, about, category, phone, whatsapp, address, banner_url, stand_number, hall, opening_hours, min_order, pickup_instructions, status'
      )
      .eq('id', id)
      .eq('status', 'active')
      .maybeSingle()

    if (error) {
      // The profile columns arrive with their own migrations; fall back to the
      // identity fields rather than failing the stand page.
      if (!/column|schema cache/i.test(String(error.message || ''))) {
        return NextResponse.json({ ok: false, error: error.message }, { status: 500 })
      }
      const retry = await supabase
        .from('exhibition_vendors')
        .select('id, name, code, phone, address, banner_url, stand_number, hall')
        .eq('id', id)
        .eq('status', 'active')
        .maybeSingle()
      if (retry.error) return NextResponse.json({ ok: false, error: retry.error.message }, { status: 500 })
      if (!retry.data) return NextResponse.json({ ok: false, error: 'Stand not found' }, { status: 404 })
      return NextResponse.json({ ok: true, stand: shape(retry.data) })
    }

    if (!data) return NextResponse.json({ ok: false, error: 'Stand not found' }, { status: 404 })
    return NextResponse.json({ ok: true, stand: shape(data) })
  } catch (e) {
    return NextResponse.json({ ok: false, error: e.message || 'Failed to load stand' }, { status: 500 })
  }
}

function shape(v) {
  return {
    id: Number(v.id),
    name: v.name || '',
    code: v.code || '',
    about: v.about || vendorAbout(v.name),
    category: v.category || vendorDeclared(v.name),
    category_labels: vendorShelfLabels(v),
    phone: v.phone || '',
    whatsapp: v.whatsapp || '',
    address: v.address || '',
    banner_url: v.banner_url || '',
    stand_number: v.stand_number || '',
    hall: v.hall || '',
    opening_hours: v.opening_hours || '',
    min_order: Number(v.min_order || 0),
    pickup_instructions: v.pickup_instructions || '',
  }
}
