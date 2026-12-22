/** @type {Map<string, number[]>} */
const windows = new Map();

const DEFAULT_LIMIT = 120;
const DEFAULT_WINDOW_MS = 60_000;

// Storefront endpoints are called by every shopper on a store, so a single
// per-shop bucket caps the WHOLE store at a few requests a second — on a busy
// store most shoppers then get 429s and a stale progress bar. These limits are
// per shopper, with a much larger per-shop ceiling as an abuse backstop.
export const CLIENT_LIMIT = 60;          // one shopper, per minute
export const SHOP_CEILING = 6000;        // whole store, per minute

// Keep the map from growing without bound: client keys are short-lived.
const SWEEP_AT = 20_000;

function sweep(now, windowMs) {
  const cutoff = now - windowMs;
  for (const [key, ts] of windows) {
    if (!ts.length || ts[ts.length - 1] <= cutoff) windows.delete(key);
  }
}

/**
 * Sliding-window rate limiter.
 * @param {string} key
 * @param {{ limit?: number, windowMs?: number, now?: number }} [opts]
 * @returns {{ allowed: boolean, retryAfter?: number }}
 */
export function checkRateLimit(key, opts = {}) {
  const limit = opts.limit ?? DEFAULT_LIMIT;
  const windowMs = opts.windowMs ?? DEFAULT_WINDOW_MS;
  const now = opts.now ?? Date.now();
  const cutoff = now - windowMs;

  let timestamps = windows.get(key);
  if (!timestamps) {
    if (windows.size >= SWEEP_AT) sweep(now, windowMs);
    timestamps = [];
    windows.set(key, timestamps);
  }

  // Prune old entries
  while (timestamps.length > 0 && timestamps[0] <= cutoff) {
    timestamps.shift();
  }

  if (timestamps.length >= limit) {
    const oldestInWindow = timestamps[0];
    const retryAfter = Math.ceil((oldestInWindow + windowMs - now) / 1000);
    return { allowed: false, retryAfter };
  }

  timestamps.push(now);
  return { allowed: true };
}

/**
 * Who is calling an app-proxy endpoint. Prefers the cart token (one per
 * shopper session), then the shopper's IP that Shopify's proxy forwards.
 * Returns '' when neither is known — the caller then falls back to the shop
 * ceiling alone.
 * @param {Request} request
 * @param {unknown} [cartToken]
 */
export function proxyClientKey(request, cartToken) {
  if (typeof cartToken === 'string' && cartToken) return 'c:' + cartToken.slice(0, 120);
  const fwd = request.headers.get('x-forwarded-for') || '';
  const ip = fwd.split(',')[0].trim() || request.headers.get('fly-client-ip') || '';
  return ip ? 'ip:' + ip.slice(0, 64) : '';
}

/**
 * Per-shopper limit plus a per-shop ceiling.
 * @param {string} scope   e.g. 'eval' or 'analytics'
 * @param {string} shopId
 * @param {string} clientKey  from proxyClientKey ('' = unknown)
 * @param {{ clientLimit?: number, shopCeiling?: number, now?: number }} [opts]
 */
export function checkProxyRateLimit(scope, shopId, clientKey, opts = {}) {
  const now = opts.now ?? Date.now();
  const shop = checkRateLimit(`${scope}:shop:${shopId}`, { limit: opts.shopCeiling ?? SHOP_CEILING, now });
  if (!shop.allowed) return shop;
  if (!clientKey) return shop;
  // An IP may be shared (office/mobile NAT, or the proxy's own address when
  // Shopify doesn't forward the shopper's), so an IP bucket is 10x a cart's.
  const base = opts.clientLimit ?? CLIENT_LIMIT;
  const limit = clientKey.startsWith('ip:') ? base * 10 : base;
  return checkRateLimit(`${scope}:client:${shopId}:${clientKey}`, { limit, now });
}
