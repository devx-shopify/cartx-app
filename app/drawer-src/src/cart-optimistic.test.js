import { describe, it, expect } from 'vitest'
import { overlayPendingAdds, createOptimisticItem } from './cart-optimistic.js'

const line = (variant_id, quantity, extra = {}) => ({
  key: 'k' + variant_id, variant_id, quantity, final_line_price: 100 * quantity, ...extra,
})

describe('overlayPendingAdds (theme add in flight)', () => {
  it('returns the cart untouched when nothing is pending', () => {
    const cart = { items: [line(1, 1)], item_count: 1 }
    expect(overlayPendingAdds(cart, [])).toBe(cart)
    expect(overlayPendingAdds(cart, null)).toBe(cart)
  })

  it('shows a new product as a placeholder line at the top', () => {
    const cart = { items: [line(1, 1)], item_count: 1, total_price: 100 }
    const out = overlayPendingAdds(cart, [createOptimisticItem(2, 1, {}, {})])
    expect(out.items.map((i) => i.variant_id)).toEqual([2, 1])
    expect(out.items[0]._cartx_unpriced).toBe(true)
    expect(out.item_count).toBe(2)
    expect(out.total_price).toBe(100) // money is never guessed
  })

  it('bumps the quantity of a product already in the cart', () => {
    const cart = { items: [line(1, 1)], item_count: 1 }
    const out = overlayPendingAdds(cart, [createOptimisticItem(1, 2, {}, {})])
    expect(out.items).toHaveLength(1)
    expect(out.items[0].quantity).toBe(3)
    expect(out.items[0]._cartx_unpriced).toBeFalsy()
    expect(out.item_count).toBe(3)
    expect(cart.items[0].quantity).toBe(1) // base cart not mutated
  })

  it('does not merge into a line with different properties (e.g. a gift)', () => {
    const cart = { items: [line(1, 1, { properties: { _freebie: 'true' } })], item_count: 1 }
    const out = overlayPendingAdds(cart, [createOptimisticItem(1, 1, {}, {})])
    expect(out.items).toHaveLength(2)
  })
})
