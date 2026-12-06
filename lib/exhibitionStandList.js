// lib/exhibitionStandList.js
// One stand as the shop's rail and grid cards draw it.
//
// The rail used to ride on the catalogue response, so every product page paid
// for all 106 stands (~26KB) to draw a strip that does not change as the member
// scrolls. It has its own request now (GET /api/exhibition/stands/rail, cached
// per branch), and this is the shape that request and any other list return, so
// a stand cannot look different in two places.
//
// The stand's full record — about, pickup instructions, opening hours, phone,
// WhatsApp, minimum order — belongs to the stand's own page and is read there
// by GET /api/exhibition/stand-detail.
import { vendorAbout, vendorDeclared } from './exhibitionVendorCategories'

// A stand's one-line pitch, for the rail card.
export function aboutLine(v) {
  const line = String(v.about || '').trim() || vendorAbout(v.name)
  return line.length > 110 ? `${line.slice(0, 109).trimEnd()}…` : line
}

export function vendorForList(v) {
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
