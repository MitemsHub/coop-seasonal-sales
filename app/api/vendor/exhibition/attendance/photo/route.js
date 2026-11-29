// app/api/vendor/exhibition/attendance/photo/route.js
// The raffle item's photo. Same storage rules as the stand's product photos:
// Supabase Storage in production, the local public folder in development.
import { NextResponse } from 'next/server'
import { writeFile, mkdir } from 'fs/promises'
import { join } from 'path'
import { existsSync } from 'fs'
import { createClient } from '@/lib/supabaseServer'
import { getVendorContext } from '../../../_session'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const TYPE_TO_EXT = { 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }

export async function POST(request) {
  try {
    const ctx = await getVendorContext(request)
    if (!ctx) return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 })

    const formData = await request.formData()
    const file = formData.get('image')
    if (!file || typeof file.arrayBuffer !== 'function') {
      return NextResponse.json({ ok: false, error: 'No photo was attached.' }, { status: 400 })
    }
    const extension = TYPE_TO_EXT[file.type]
    if (!extension) {
      return NextResponse.json({ ok: false, error: 'Only JPG, PNG and WebP photos are allowed.' }, { status: 400 })
    }
    if (file.size > 4 * 1024 * 1024) {
      return NextResponse.json({ ok: false, error: 'That photo is over 4MB. Try a smaller one.' }, { status: 400 })
    }

    const bytes = Buffer.from(await file.arrayBuffer())
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const fileName = `raffle-${stamp}.${extension}`

    try {
      const supabase = createClient()
      const bucket = process.env.EXHIBITION_IMAGES_BUCKET || 'exhibition-images'
      const path = `attendance/${ctx.vendor_id}/${fileName}`
      const { data: bucketInfo, error: bucketErr } = await supabase.storage.getBucket(bucket)
      if (bucketErr || !bucketInfo) {
        await supabase.storage.createBucket(bucket, { public: true })
      }
      const { error: upErr } = await supabase.storage.from(bucket).upload(path, bytes, {
        contentType: file.type,
        upsert: false,
      })
      if (!upErr) {
        const { data: pub } = await supabase.storage.from(bucket).getPublicUrl(path)
        if (pub?.publicUrl) return NextResponse.json({ ok: true, url: pub.publicUrl })
      }
      console.warn('Attendance photo upload failed:', upErr?.message)
      if (process.env.NODE_ENV === 'production') {
        return NextResponse.json({ ok: false, error: 'Photo storage is unavailable right now.' }, { status: 500 })
      }
    } catch (e) {
      console.warn('Attendance photo storage unavailable:', e?.message)
      if (process.env.NODE_ENV === 'production') {
        return NextResponse.json({ ok: false, error: 'Photo storage is unavailable right now.' }, { status: 500 })
      }
    }

    const dir = join(process.cwd(), 'public', 'images', 'attendance', String(ctx.vendor_id))
    if (!existsSync(dir)) await mkdir(dir, { recursive: true })
    await writeFile(join(dir, fileName), bytes)
    return NextResponse.json({ ok: true, url: `/images/attendance/${ctx.vendor_id}/${fileName}` })
  } catch (e) {
    console.error('Attendance photo error:', e)
    return NextResponse.json({ ok: false, error: 'Could not save that photo.' }, { status: 500 })
  }
}
