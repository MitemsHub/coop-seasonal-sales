// app/api/upload-item-image/route.js
// Item photo upload for the admin item desk (reached from ImageUpload.jsx).
//
// Security, in order: only an admin session may write here; the file must
// actually be a JPG/PNG/WebP (proved from its bytes, not the Content-Type the
// browser claims); the SKU is turned into a safe path segment; and the stored
// object is served as the type the bytes proved.
import { NextResponse } from 'next/server'
import { writeFile, mkdir } from 'fs/promises'
import { join } from 'path'
import { existsSync } from 'fs'
import { createClient } from '@/lib/supabaseServer'
import { validateSession } from '@/lib/validation'
import { sniffImageType, IMAGE_EXTENSION_BY_TYPE } from '@/lib/imageSignature'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const MAX_BYTES = 5 * 1024 * 1024
const ALLOWED_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp']

// A photo at a given path never changes: the URL carries ?v=<timestamp>, so a
// replacement is a new URL. A year of immutable caching means a member's second
// look at a product costs no bytes at all, instead of re-downloading after the
// one-hour default.
const CACHE_CONTROL = '31536000'

export async function POST(request) {
  try {
    // This route had no auth at all: anyone who found it could write files into
    // the public bucket, and `upsert` let them overwrite another item's photo.
    // Only the admin item desk uses it.
    const session = await validateSession(request, 'admin')
    if (!session.valid) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const formData = await request.formData()
    const file = formData.get('image')
    const sku = String(formData.get('sku') || '').trim()

    if (!file || typeof file.arrayBuffer !== 'function') {
      return NextResponse.json({ error: 'No file uploaded' }, { status: 400 })
    }
    if (!sku) {
      return NextResponse.json({ error: 'SKU is required' }, { status: 400 })
    }
    if (file.size > MAX_BYTES) {
      return NextResponse.json({ error: 'File size too large. Maximum 5MB allowed.' }, { status: 400 })
    }

    const buffer = Buffer.from(await file.arrayBuffer())
    const mime = sniffImageType(buffer)
    if (!mime) {
      return NextResponse.json(
        { error: 'Invalid file type. Only JPG, PNG, and WebP are allowed.' },
        { status: 400 }
      )
    }
    const extension = IMAGE_EXTENSION_BY_TYPE[mime]

    // The SKU becomes a storage path segment, so strip anything that could walk
    // out of it (../, slashes, quotes) rather than trusting the form value.
    const safeSku = sku.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 60) || 'image'
    const filename = `${safeSku}.${extension}`

    // Try Supabase Storage first (serverless-friendly). In production, do NOT
    // fall back to the local filesystem: it is not writable and the path would
    // not exist for members.
    try {
      const supabase = createClient()
      const bucket = process.env.ITEM_IMAGES_BUCKET || 'item-images'
      const path = `items/${filename}`

      const { data: bucketInfo, error: bucketInfoErr } = await supabase.storage.getBucket(bucket)
      if (bucketInfoErr || !bucketInfo) {
        await supabase.storage.createBucket(bucket, {
          public: true,
          fileSizeLimit: MAX_BYTES,
          allowedMimeTypes: ALLOWED_MIME_TYPES,
        })
      }

      const { error: upErr } = await supabase.storage.from(bucket).upload(path, buffer, {
        contentType: mime,
        upsert: true,
        cacheControl: CACHE_CONTROL,
      })
      if (!upErr) {
        const { data: pub } = await supabase.storage.from(bucket).getPublicUrl(path)
        const publicUrl = pub?.publicUrl || ''
        if (publicUrl) {
          // Cache-busting query param: a replaced photo must not be served from
          // the old (now immutable) URL.
          const versionedUrl = `${publicUrl}?v=${Date.now()}`
          return NextResponse.json({
            success: true,
            imageUrl: versionedUrl,
            message: 'Image uploaded successfully',
          })
        }
      }
      console.warn('Supabase Storage upload failed or no public URL:', upErr?.message)
      if (process.env.NODE_ENV === 'production') {
        return NextResponse.json(
          { error: 'Image storage is unavailable in production. Check Supabase keys and bucket settings.' },
          { status: 500 }
        )
      }
    } catch (e) {
      console.warn('Supabase Storage not available:', e?.message)
      if (process.env.NODE_ENV === 'production') {
        return NextResponse.json(
          { error: 'Image storage is unavailable in production. Ensure SUPABASE env vars and public bucket.' },
          { status: 500 }
        )
      }
    }

    // Local filesystem fallback (development only).
    const uploadDir = join(process.cwd(), 'public', 'images', 'items')
    if (!existsSync(uploadDir)) {
      await mkdir(uploadDir, { recursive: true })
    }
    const filepath = join(uploadDir, filename)
    await writeFile(filepath, buffer)
    const imageUrl = `/images/items/${filename}?v=${Date.now()}`

    return NextResponse.json({ success: true, imageUrl, message: 'Image uploaded successfully' })
  } catch (error) {
    console.error('Upload error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

// Handle other HTTP methods
export async function GET() {
  return NextResponse.json({ error: 'Method not allowed' }, { status: 405 })
}
