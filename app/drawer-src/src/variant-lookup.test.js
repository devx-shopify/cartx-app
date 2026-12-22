import { describe, it, expect } from 'vitest';
import { metaFromNode, metaFromCartLine, toCents } from './variant-lookup';

describe('variant-lookup', () => {
  it('maps a Storefront variant node to line meta', () => {
    const m = metaFromNode({ id: 'gid://shopify/ProductVariant/1', title: 'Nazakat', price: { amount: '349.0' }, compareAtPrice: { amount: '695.0' }, image: { url: 'https://cdn.shopify.com/a.jpg' }, product: { id: 'gid://shopify/Product/9', title: 'Jhalak Enriched Lipstick', handle: 'jhalak', featuredImage: { url: 'https://cdn.shopify.com/b.jpg' } } });
    expect(m).toMatchObject({ price: 34900, compare_at: 69500, product_title: 'Jhalak Enriched Lipstick', variant_title: 'Nazakat', image: 'https://cdn.shopify.com/a.jpg', handle: 'jhalak', product_id: 9 });
  });
  it('drops Default Title, equal compare-at, falls back to product image', () => {
    const m = metaFromNode({ title: 'Default Title', price: { amount: '99' }, compareAtPrice: { amount: '99' }, image: null, product: { id: 'gid://shopify/Product/2', title: 'Tint', handle: 't', featuredImage: { url: 'x.jpg' } } });
    expect(m.variant_title).toBeNull();
    expect(m.title).toBe('Tint');
    expect(m.compare_at).toBeNull();
    expect(m.image).toBe('x.jpg');
  });
  it('rejects nodes without price (null / not a variant)', () => {
    expect(metaFromNode(null)).toBeNull();
    expect(metaFromNode({ product: {} })).toBeNull();
  });
  it('cart line meta ignores unpriced placeholders', () => {
    expect(metaFromCartLine({ _cartx_unpriced: true, price: 0 })).toBeNull();
    expect(metaFromCartLine({ price: 100, product_title: 'A', variant_title: 'Default Title' }).variant_title).toBeNull();
    expect(toCents('12.5')).toBe(1250);
  });
});
