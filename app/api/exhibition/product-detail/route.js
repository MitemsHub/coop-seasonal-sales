// app/api/exhibition/product-detail/route.js
//   GET /api/exhibition/product-detail?id=NNN
// The copy and photo gallery for one product, read when a member opens the
// details popup. The catalogue list deliberately carries only the cover: nine
// thousand product pages' worth of descriptions and photo lists was 3.5MB on
// every shop load for the sixteen cards on screen.
import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabaseServer'
import { validateSession } from '@/lib/validation'
import { cleanProductImages } from '@/lib/exhibitionProductImages'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET(request) {
  // A signed-in member or admin only: this is shop content, not public data.
  const session = await validateSession(request)
  if (!session.valid) return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 })

  const id = Math.trunc(Number(new URL(request.url).searchParams.get('id') || 0))
  if (!(id > 0)) return NextResponse.json({ ok: false, error: 'id is required' }, { status: 400 })

  try {
    const supabase = createClient()
    // Only a product that is actually on sale answers: an archived or
    // unapproved product must not leak through a guessed id.
    const { data, error } = await supabase
      .from('exhibition_products')
      .select('id, description, image_url, image_urls')
      .eq('id', id)
      .eq('status', 'active')
      .eq('approval_status', 'approved')
      .maybeSingle()

    if (error) {
      // image_urls arrives with its own migration; fall back without it.
      if (!/image_urls|schema cache/i.test(String(error.message || ''))) {
        return NextResponse.json({ ok: false, error: error.message }, { status: 500 })
      }
      const retry = await supabase
        .from('exhibition_products')
        .select('id, description, image_url')
        .eq('id', id)
        .eq('status', 'active')
        .eq('approval_status', 'approved')
        .maybeSingle()
      if (retry.error) return NextResponse.json({ ok: false, error: retry.error.message }, { status: 500 })
      if (!retry.data) return NextResponse.json({ ok: false, error: 'Product not found' }, { status: 404 })
      return NextResponse.json({
        ok: true,
        id: Number(retry.data.id),
        description: retry.data.description || '',
        images: cleanProductImages([retry.data.image_url]),
      })
    }

    if (!data) return NextResponse.json({ ok: false, error: 'Product not found' }, { status: 404 })

    return NextResponse.json({
      ok: true,
      id: Number(data.id),
      description: data.description || '',
      images: cleanProductImages([...(Array.isArray(data.image_urls) ? data.image_urls : []), data.image_url]),
    })
  } catch (e) {
    return NextResponse.json({ ok: false, error: e.message || 'Failed to load product' }, { status: 500 })
  }
}
