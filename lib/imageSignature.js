// lib/imageSignature.js
// The browser's Content-Type is a claim, not evidence. An upload can say
// "image/jpeg" while carrying HTML, SVG or a zip, and it used to be stored in a
// public bucket under the extension the client asked for. These helpers read the
// first bytes of the file and return the type they prove, so a route stores
// what the file actually is — or refuses it.
//
// Only the three raster formats the app accepts are recognised. SVG is
// deliberately absent: it is a document that can carry script, and nothing in
// the product catalogue needs it.

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

export const IMAGE_EXTENSION_BY_TYPE = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
}

/**
 * The real image type of these bytes, or null when they are not a JPG, PNG or
 * WebP at all.
 *
 * @param {Buffer|Uint8Array} bytes
 * @returns {'image/jpeg'|'image/png'|'image/webp'|null}
 */
export function sniffImageType(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || [])
  if (buf.length < 12) return null

  // JPEG: SOI marker at offset 0 (FF D8 FF).
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'

  // PNG: the 8-byte signature.
  if (PNG_SIGNATURE.every((byte, i) => buf[i] === byte)) return 'image/png'

  // WebP: RIFF container with a WEBP fourcc at offset 8.
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp'
  }

  return null
}
