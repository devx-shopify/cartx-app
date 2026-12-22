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

describe('overlayPendingAdds money (theme add with variant lookup)', () => {
  const base = { items: [], item_count: 0, total_price: 0, original_total_price: 0, total_discount: 0, items_subtotal_price: 0 };
  it('priced pending line adds its money to the totals', () => {
    const line = createOptimisticItem(5, 1, {}, { price: 34900, compare_at: 69500, title: 'Lipstick', product_id: 9 });
    const out = overlayPendingAdds(base, [line]);
    expect(out.item_count).toBe(1);
    expect(out.total_price).toBe(34900);
    expect(out.original_total_price).toBe(69500);
    expect(out.items[0].title).toBe('Lipstick');
  });
  it('unpriced placeholder adds no money', () => {
    const out = overlayPendingAdds(base, [createOptimisticItem(5, 1, {}, { product_id: 9 })]);
    expect(out.item_count).toBe(1);
    expect(out.total_price).toBe(0);
  });
  it('re-adding a variant already in the cart bumps qty and money at its cart price', () => {
    const cur = { key: 'k', id: 5, variant_id: 5, quantity: 1, properties: {}, price: 30000, final_price: 30000, original_price: 30000, final_line_price: 30000, line_price: 30000, original_line_price: 30000 };
    const b = { ...base, items: [cur], item_count: 1, total_price: 30000, original_total_price: 30000, items_subtotal_price: 30000 };
    const out = overlayPendingAdds(b, [createOptimisticItem(5, 1, {}, { price: 34900 })]);
    expect(out.items).toHaveLength(1);
    expect(out.items[0].quantity).toBe(2);
    expect(out.items[0]._cartx_external).toBe(true);
    expect(out.total_price).toBe(60000);
  });
});

describe('overlayPendingAdds keepMoney (cart already discounted)', () => {
  it('shows the line but keeps the confirmed totals', () => {
    const base = { items: [], item_count: 0, total_price: 34900, original_total_price: 69800, total_discount: 34900, items_subtotal_price: 34900 };
    const out = overlayPendingAdds(base, [createOptimisticItem(5, 1, {}, { price: 34900, title: 'X' })], { keepMoney: true });
    expect(out.items).toHaveLength(1);
    expect(out.item_count).toBe(1);
    expect(out.total_price).toBe(34900);
  });
});
