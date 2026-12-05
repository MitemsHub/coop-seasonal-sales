import { describe, expect, it } from 'vitest'
import { sniffImageType } from './imageSignature'

const jpeg = () => Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01])
const png = () => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
const webp = () => Buffer.from('RIFFxxxxWEBPVP8 ', 'ascii')

describe('sniffImageType', () => {
  it('recognises the three formats the upload routes accept', () => {
    expect(sniffImageType(jpeg())).toBe('image/jpeg')
    expect(sniffImageType(png())).toBe('image/png')
    expect(sniffImageType(webp())).toBe('image/webp')
  })

  it('accepts a Uint8Array, as a request body gives it', () => {
    expect(sniffImageType(new Uint8Array(png()))).toBe('image/png')
  })

  it('refuses an HTML page uploaded with an image content type', () => {
    expect(sniffImageType(Buffer.from('<!doctype html><script>alert(1)</script>'))).toBeNull()
  })

  it('refuses SVG, which is a document that can carry script', () => {
    expect(sniffImageType(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>'))).toBeNull()
  })

  it('refuses an empty or truncated upload', () => {
    expect(sniffImageType(Buffer.alloc(0))).toBeNull()
    expect(sniffImageType(Buffer.from([0xff, 0xd8]))).toBeNull()
  })
})
