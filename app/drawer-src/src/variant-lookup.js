// Look up a variant's display data (title, image, price) by id, fast enough to
// show a just-added product in the drawer before the theme's /cart/add returns.
//
// The theme's add request only tells us the variant id. Without this the
// drawer opened on a blank placeholder line and a ₹0 total for ~1.2s.
//
// Source: the store's own Storefront API (/api/<version>/graphql.json, same
// origin, tokenless access — ~160ms measured on justherbs.in), so it adds no
// outside origin to shopify.app.toml [network_access]. Prices come back in the
// shopper's market via @inContext(country). Results are cached per session,
// and lines already in the cart seed the cache so re-adds need no request.

var API_VERSION = '2026-01';
var _cache = {};      // variantId -> meta (createOptimisticItem shape)
var _inflight = {};   // variantId -> Promise<meta|null>

export function toCents(amount) {
  var n = parseFloat(amount);
  return isFinite(n) ? Math.round(n * 100) : null;
}

function numericId(gid) {
  var m = String(gid || '').match(/(\d+)$/);
  return m ? m[1] : null;
}

// Storefront ProductVariant node -> createOptimisticItem meta.
export function metaFromNode(node) {
  if (!node || !node.price || !node.product) return null;
  var price = toCents(node.price.amount);
  if (price == null) return null;
  var compare = node.compareAtPrice ? toCents(node.compareAtPrice.amount) : null;
  var variantTitle = node.title && node.title !== 'Default Title' ? node.title : null;
  var p = node.product;
  var image = (node.image && node.image.url) || (p.featuredImage && p.featuredImage.url) || null;
  return {
    price: price,
    compare_at: compare && compare > price ? compare : null,
    title: variantTitle ? p.title + ' - ' + variantTitle : p.title,
    product_title: p.title,
    variant_title: variantTitle,
    image: image,
    handle: p.handle || '',
    product_id: numericId(p.id) ? Number(numericId(p.id)) : null,
    // Same shape as /cart.js so the line shows "Color: Nazakat" at once.
    options_with_values: variantTitle && Array.isArray(node.selectedOptions)
      ? node.selectedOptions.map(function (o) { return { name: o.name, value: o.value }; })
      : null,
  };
}

// A /cart.js line -> meta, so variants already in the cart resolve instantly.
export function metaFromCartLine(it) {
  if (!it || it._cartx_unpriced || it.price == null) return null;
  return {
    price: it.price,
    compare_at: it.original_price && it.original_price > it.price ? it.original_price : null,
    title: it.title || it.product_title || '',
    product_title: it.product_title || it.title || '',
    variant_title: it.variant_title && it.variant_title !== 'Default Title' ? it.variant_title : null,
    image: it.image || (it.featured_image && it.featured_image.url) || null,
    handle: it.handle || '',
    product_id: it.product_id != null ? Number(it.product_id) : null,
    options_with_values: it.options_with_values || null,
  };
}

export function seedFromCart(cart) {
  var items = (cart && cart.items) || [];
  for (var i = 0; i < items.length; i++) {
    var it = items[i];
    // Gifts are priced 0 on the line; don't let them stand in for the paid price.
    if (it.properties && (it.properties._offer_id || it.properties._cartx_gift)) continue;
    if (it.final_price === 0 && it.price > 0) continue;
    var meta = metaFromCartLine(it);
    if (meta && it.variant_id) _cache[String(it.variant_id)] = meta;
  }
}

export function getCachedVariant(id) { return _cache[String(id)] || null; }

function shopperCountry() {
  try {
    var c = window.Shopify && window.Shopify.country;
    return typeof c === 'string' && /^[A-Z]{2}$/.test(c) ? c : null;
  } catch (_) { return null; }
}

function rootPath() {
  try {
    var r = window.Shopify && window.Shopify.routes && window.Shopify.routes.root;
    return typeof r === 'string' && r ? r : '/';
  } catch (_) { return '/'; }
}

var QUERY = 'query CartxVariants($ids: [ID!]!) { nodes(ids: $ids) { ... on ProductVariant { id title price { amount } compareAtPrice { amount } image { url } selectedOptions { name value } product { id title handle featuredImage { url } } } } }';
var QUERY_CTX = 'query CartxVariants($ids: [ID!]!, $country: CountryCode) @inContext(country: $country) { nodes(ids: $ids) { ... on ProductVariant { id title price { amount } compareAtPrice { amount } image { url } selectedOptions { name value } product { id title handle featuredImage { url } } } } }';

async function fetchVariants(ids) {
  var country = shopperCountry();
  var body = { query: country ? QUERY_CTX : QUERY, variables: { ids: ids.map(function (id) { return 'gid://shopify/ProductVariant/' + id; }) } };
  if (country) body.variables.country = country;
  // Storefront API lives at the shop root (not under a /en-in locale prefix).
  var res = await fetch('/api/' + API_VERSION + '/graphql.json', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
    body: JSON.stringify(body),
    credentials: 'same-origin',
  });
  if (!res.ok) return {};
  var json = await res.json();
  var out = {};
  var nodes = (json && json.data && json.data.nodes) || [];
  for (var i = 0; i < nodes.length; i++) {
    var meta = metaFromNode(nodes[i]);
    var id = nodes[i] && numericId(nodes[i].id);
    if (meta && id) out[id] = meta;
  }
  return out;
}

// Resolve metas for variant ids: { [id]: meta }. Ids that can't be resolved
// are simply missing — callers keep the placeholder for those. Never throws.
export function lookupVariants(ids) {
  var want = [];
  var waits = [];
  (ids || []).forEach(function (raw) {
    var id = String(raw);
    if (!/^\d+$/.test(id) || _cache[id] || want.indexOf(id) !== -1) return;
    if (_inflight[id]) { waits.push(_inflight[id]); return; }
    want.push(id);
  });
  if (want.length) {
    var batch = fetchVariants(want).catch(function () { return {}; });
    want.forEach(function (id) {
      _inflight[id] = batch.then(function (found) {
        delete _inflight[id];
        if (found[id]) _cache[id] = found[id];
        return found[id] || null;
      });
      waits.push(_inflight[id]);
    });
  }
  return Promise.all(waits).then(function () {
    var out = {};
    (ids || []).forEach(function (raw) { var m = _cache[String(raw)]; if (m) out[String(raw)] = m; });
    return out;
  });
}

// Exposed for tests.
export function _resetVariantCache() { _cache = {}; _inflight = {}; }
export { rootPath as _rootPath };
