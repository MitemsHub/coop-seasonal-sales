// lib/stockOutAlerts.test.js
// The link between the notification and the popup: the product id travels in
// the href, so writing it and reading it back has to round-trip exactly.
import { describe, it, expect } from 'vitest'
import { stockOutHref, productIdFromHref } from './stockOutAlerts'

describe('stock-out alert link', () => {
  it('round-trips the product id through the href', () => {
    expect(productIdFromHref(stockOutHref(412))).toBe(412)
  })

  it('ignores hrefs that carry no product', () => {
    expect(productIdFromHref('')).toBeNull()
    expect(productIdFromHref('/vendor/products')).toBeNull()
    expect(productIdFromHref('/vendor/products?restock=')).toBeNull()
  })

  it('reads the id out of a longer query string', () => {
    expect(productIdFromHref('/vendor/products?status=active&restock=7&page=2')).toBe(7)
  })
})
