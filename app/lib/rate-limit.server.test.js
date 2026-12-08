import { describe, it, expect } from 'vitest'
import { checkProxyRateLimit, proxyClientKey, CLIENT_LIMIT } from './rate-limit.server.js'

const req = (headers = {}) => new Request('https://x.test/apps/cartx/evaluate-cart', { headers })

describe('proxy rate limit', () => {
  it('limits each shopper separately, so one busy shopper never blocks the store', () => {
    const now = 1_000_000
    for (let i = 0; i < CLIENT_LIMIT; i++) {
      expect(checkProxyRateLimit('t1', 'shop-a', 'c:one', { now }).allowed).toBe(true)
    }
    expect(checkProxyRateLimit('t1', 'shop-a', 'c:one', { now }).allowed).toBe(false)
    expect(checkProxyRateLimit('t1', 'shop-a', 'c:two', { now }).allowed).toBe(true)
  })

  it('lets 500 different shoppers through in one minute (old per-shop cap was 120)', () => {
    const now = 2_000_000
    let ok = 0
    for (let i = 0; i < 500; i++) if (checkProxyRateLimit('t2', 'shop-b', 'c:' + i, { now }).allowed) ok++
    expect(ok).toBe(500)
  })

  it('still enforces a store-wide ceiling', () => {
    const now = 3_000_000
    for (let i = 0; i < 5; i++) checkProxyRateLimit('t3', 'shop-c', 'c:' + i, { now, shopCeiling: 5 })
    expect(checkProxyRateLimit('t3', 'shop-c', 'c:new', { now, shopCeiling: 5 }).allowed).toBe(false)
  })

  it('frees the bucket after the window', () => {
    const now = 4_000_000
    for (let i = 0; i <= CLIENT_LIMIT; i++) checkProxyRateLimit('t4', 'shop-d', 'c:x', { now })
    expect(checkProxyRateLimit('t4', 'shop-d', 'c:x', { now }).allowed).toBe(false)
    expect(checkProxyRateLimit('t4', 'shop-d', 'c:x', { now: now + 61_000 }).allowed).toBe(true)
  })

  it('keys by cart token, then forwarded IP, else unknown', () => {
    expect(proxyClientKey(req({ 'x-forwarded-for': '1.2.3.4, 10.0.0.1' }), 'tok123')).toBe('c:tok123')
    expect(proxyClientKey(req({ 'x-forwarded-for': '1.2.3.4, 10.0.0.1' }))).toBe('ip:1.2.3.4')
    expect(proxyClientKey(req({ 'fly-client-ip': '5.6.7.8' }))).toBe('ip:5.6.7.8')
    expect(proxyClientKey(req())).toBe('')
  })
})
