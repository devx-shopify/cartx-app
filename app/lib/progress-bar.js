// Progress bar builder, shared by the server (evaluate/bar.server.js
// re-exports it) and the storefront drawer bundle (rules.js), so the drawer's
// instant bar has exactly the milestones the server sends — same labels, icons,
// order and page rules. A drifted drawer copy that only knew promotions made
// Settings milestones pop in a moment later (layout shift). Keep this file and
// its imports dependency-free; a change here needs BOTH deploys.
import { pageMatch, getActiveEntries, customerMatchesTags, exclusiveMilestones, pageOnlyMilestones, targetsPage } from './page-target.js'
import { resolveTemplate } from './template.js'
import { orderTiers } from './tier-order.js'
import { isScoped, scopedTotals, sourceKey } from './line-match.js'

function milestoneEntry(m) {
  return {
    id: m.id,
    source: 'visual_milestone',
    // Visual milestones are not promotions — no promotion_id/type so the
    // drawer-side observer skips them.
    promotion_id: null,
    promotion_type: null,
    threshold: m.trigger.threshold,
    trigger_type: m.trigger.type,
    label: m.label,
    sub_label: m.sub_label || null,
    top_message: m.top_message || null,
    icon_url: m.icon_url || null,
    _source: m.source || null,
  }
}

/**
 * The trigger source behind a bar tier (by its `scope_ref`), looked up in the
 * config. The drawer uses it to re-count a scoped milestone on every cart change.
 */
export function tierSource(config, scopeRef) {
  if (!config || !scopeRef) return null
  const offers = config.offers || []
  for (const o of offers) if (o.id === scopeRef) return o.source || null
  const ms = (config.progress_bar && config.progress_bar.visual_milestones) || []
  for (const m of ms) if (m.id === scopeRef) return m.source || null
  return null
}

// Bar entries for one offer: one per tier for a volume discount, else one.
function offerEntries(offer) {
  if (offer.reward?.type === 'volume_discount') {
    const tiers = (offer.reward.tiers || []).slice().sort((a, b) => a.quantity - b.quantity)
    return tiers.map((tier) => {
      const tierMainLabel = `Buy ${tier.quantity}`
      const tierSubLabel = offer.reward.discount_mode === 'fixed_total'
        ? `₹${tier.value}`
        : `${tier.value}% OFF`
      return {
        id: offer.id + '_tier_' + tier.quantity,
        source: 'volume_discount',
        promotion_id: offer.id,
        promotion_type: 'offer',
        threshold: tier.quantity,
        trigger_type: 'quantity',
        label: tierMainLabel,
        sub_label: tierSubLabel,
        icon_url: offer.bar.icon_url || null,
        top_message: `Add [[QTY]] more for ${tierMainLabel} @ ${tierSubLabel}!`,
        ribbon_message: null,
        _volume_tier_value: tier.value,
        _volume_discount_mode: offer.reward.discount_mode,
        // Volume tiers count only the offer's products/collection, like the
        // discount Function does.
        _source: offer.source || null,
        _scope_ref: offer.id,
      }
    })
  }
  return [{
    id: offer.id,
    source: 'offer',
    promotion_id: offer.id,
    promotion_type: 'offer',
    threshold:
      offer.trigger.price_threshold || offer.trigger.quantity_threshold,
    trigger_type: offer.trigger.price_threshold ? 'price' : 'quantity',
    label: offer.bar.label,
    sub_label: offer.bar.sub_label || null,
    icon_url: offer.bar.icon_url || null,
    top_message: offer.bar.top_message || null,
    ribbon_message: offer.bar.ribbon_message || null,
    // "A collection" counts only that collection; "specific products" is a
    // presence trigger, so its bar keeps the whole-cart value.
    _source: offer.source?.type === 'collection' ? offer.source : null,
    _scope_ref: offer.id,
  }]
}

// (No Array#flatMap: the drawer bundle targets es2018.)
function allOfferEntries(offers) {
  const out = []
  for (const o of offers) out.push(...offerEntries(o))
  return out
}

function claimEntry(claim) {
  return {
    id: claim.id,
    source: 'claim_gift',
    promotion_id: claim.id,
    promotion_type: 'claim-gift',
    threshold: claim.trigger.threshold,
    trigger_type: claim.trigger.type,
    label: claim.bar.label,
    sub_label: claim.bar.sub_label || null,
    icon_url: claim.bar.icon_url || null,
    top_message: claim.bar.locked_message || null,
  }
}

function collectBarEntries(config, page, customer) {
  const milestones = config.progress_bar.visual_milestones || []
  // "Only this milestone": on its page the bar shows just those milestones.
  const exclusive = exclusiveMilestones(milestones, page, customer)
  if (exclusive.length > 0) return exclusive.map(milestoneEntry)

  const barOffers = (config.offers || []).filter(
    (o) => o.enabled && o.bar?.show && customerMatchesTags(o, customer),
  )
  const barClaims = (config.claim_gifts || []).filter(
    (c) => c.enabled && c.bar?.show && customerMatchesTags(c, customer),
  )

  // "Only this page's promotions": on its page the bar shows every milestone,
  // offer and claim gift targeted at this page; "All pages" ones are hidden.
  if (pageOnlyMilestones(milestones, page, customer).length > 0) {
    const here = (e) => targetsPage(e, page)
    return [
      ...allOfferEntries(barOffers.filter(here)),
      ...barClaims.filter(here).map(claimEntry),
      ...milestones
        .filter((m) => m.enabled && here(m) && customerMatchesTags(m, customer))
        .map(milestoneEntry),
    ]
  }

  // Page-specific offers take priority over global ones
  const activeOffers = getActiveEntries(page, barOffers)
  const entries = allOfferEntries(activeOffers)

  // Coupons no longer contribute to the progress bar — they're showcase only

  // When page-specific offers matched, global claims and milestones are
  // suppressed; milestones targeted at this page still show.
  const hasPageSpecificOffers = activeOffers.some(
    (o) => !(o.page_handles || []).includes('/')
  )

  const activeClaims = hasPageSpecificOffers ? [] : getActiveEntries(page, barClaims)
  entries.push(...activeClaims.map(claimEntry))

  for (const m of milestones) {
    if (!m.enabled) continue
    if (!pageMatch(m.page_handles, page)) continue
    if (hasPageSpecificOffers && !targetsPage(m, page)) continue
    if (!customerMatchesTags(m, customer)) continue
    entries.push(milestoneEntry(m))
  }

  return entries
}

function mergeCollisions(entries) {
  const groups = new Map()
  for (const e of entries) {
    // Same threshold AND same lines counted — a collection milestone at ₹999
    // is a different marker from a whole-cart one at ₹999.
    const key = e.threshold + '|' + sourceKey(e._source)
    if (!groups.has(key)) {
      groups.set(key, [])
    }
    groups.get(key).push(e)
  }

  const merged = []
  for (const [, group] of groups) {
    if (group.length === 1) {
      merged.push(group[0])
    } else {
      // For analytics impressions, fire against the first underlying source.
      // The full list is retained on `sources` for future per-source tracking.
      merged.push({
        ...group[0],
        label: group.map((e) => e.label).join('\n+ '),
        top_message: (group.find((e) => e.top_message) || {}).top_message || null,
        sources: group.map((e) => ({ id: e.id, source: e.source, promotion_id: e.promotion_id, promotion_type: e.promotion_type })),
      })
    }
  }
  return merged
}

// A tier's own current value: its scoped total when it counts only some lines.
function valueOf(tier, currentValue) {
  return tier._cv != null ? tier._cv : currentValue
}

function computeBarState(tiers, currentValue, allCompleteMsg, moneyFormat, decimals) {
  const segmentWidth = 100 / tiers.length
  let progress = 0
  let nextFound = false
  let topMessage = null
  let prevThreshold = 0

  for (const tier of tiers) {
    const cv = valueOf(tier, currentValue)
    if (cv >= tier.threshold) {
      tier.state = 'active'
      progress += segmentWidth
    } else if (!nextFound) {
      tier.state = 'next'
      const remaining = tier.threshold - cv
      const segmentRange = tier.threshold - prevThreshold
      const segmentProgress = segmentRange > 0 ? Math.max(0, cv - prevThreshold) / segmentRange : 0
      progress += segmentProgress * segmentWidth
      nextFound = true
      topMessage = tier.top_message
        ? resolveTemplate(
            tier.top_message,
            {
              PRICE: tier._volume_tier_value || remaining,
              QTY: remaining,
            },
            moneyFormat,
            decimals
          )
        : null
    } else {
      tier.state = 'inactive'
    }
    prevThreshold = tier.threshold
  }

  if (!nextFound) {
    topMessage = allCompleteMsg
  }

  return {
    enabled: true,
    mode: tiers[0]?.trigger_type || null,
    progress_pct: Math.min(progress, 100),
    top_message: topMessage,
    tiers: tiers.map((t) => ({
      id: t.id,
      source: t.source,
      promotion_id: t.promotion_id || null,
      promotion_type: t.promotion_type || null,
      threshold: t.threshold,
      trigger_type: t.trigger_type,
      label: t.label,
      sub_label: t.sub_label,
      icon_url: t.icon_url,
      state: t.state,
      apply_button: t.apply_button,
      ribbon_message: t.ribbon_message || null,
      scope_ref: t._cv != null ? t._scope_ref : null,
    })),
  }
}

function computeTierStates(tiers, currentValue, moneyFormat, decimals) {
  let nextFound = false
  let prevThreshold = 0
  return tiers.map((tier) => {
    let state
    let topMsg = null
    const cv = valueOf(tier, currentValue)
    if (cv >= tier.threshold) {
      state = 'active'
    } else if (!nextFound) {
      state = 'next'
      nextFound = true
      const remaining = tier.threshold - cv
      topMsg = tier.top_message
        ? resolveTemplate(tier.top_message, { PRICE: tier._volume_tier_value || remaining, QTY: remaining }, moneyFormat, decimals)
        : null
    } else {
      state = 'inactive'
    }
    const result = {
      ...tier,
      state,
      _top_message: topMsg,
      _prevThreshold: prevThreshold,
      _trigger_type: tier.trigger_type,
    }
    prevThreshold = tier.threshold
    return result
  })
}

// `items` (the cart lines) lets milestones scoped to products/a collection
// count only their lines; without it every milestone uses the cart totals.
export function buildBar(config, page, adjustedTotal, adjustedQty, moneyFormat, customer, items) {
  if (!config?.progress_bar?.enabled) return null
  const decimals = config.drawer?.layout?.price_decimals

  const entries = collectBarEntries(config, page, customer)
  if (entries.length === 0) return null

  if (items) {
    for (const e of entries) {
      if (!isScoped(e._source)) continue
      const scoped = scopedTotals(items, e._source)
      e._cv = e.trigger_type === 'price' ? scoped.total : scoped.qty
      e._scope_ref = e._scope_ref || e.id
    }
  }

  const tierOrder = config.progress_bar.tier_order || []

  // Separate entries by trigger type
  const priceEntries = entries.filter((e) => e.trigger_type === 'price')
  const qtyEntries = entries.filter((e) => e.trigger_type === 'quantity')

  // If both types exist, compute each independently and merge the tiers
  if (priceEntries.length > 0 && qtyEntries.length > 0) {
    const priceMerged = mergeCollisions(priceEntries)
    priceMerged.sort((a, b) => a.threshold - b.threshold)
    const priceTiers = computeTierStates(priceMerged, adjustedTotal, moneyFormat, decimals)

    const qtyMerged = mergeCollisions(qtyEntries)
    qtyMerged.sort((a, b) => a.threshold - b.threshold)
    const qtyTiers = computeTierStates(qtyMerged, adjustedQty, moneyFormat, decimals)

    // States are worked out in amount order above; this is display order only.
    // With no saved order it is price then quantity, each by amount, which is
    // what this bar has always shown (and so the same "next" milestone).
    const allTiers = orderTiers([...priceTiers, ...qtyTiers], tierOrder)
    const nextTier = allTiers.find((t) => t.state === 'next')
    const allComplete = allTiers.every((t) => t.state === 'active')

    // Compute combined progress
    const totalSegments = allTiers.length
    const activeCount = allTiers.filter((t) => t.state === 'active').length
    let progressPct = (activeCount / totalSegments) * 100
    if (nextTier) {
      // Add partial progress for the next tier
      const cvNext = valueOf(nextTier, nextTier._trigger_type === 'price' ? adjustedTotal : adjustedQty)
      const partial = (cvNext - (nextTier._prevThreshold || 0)) / (nextTier.threshold - (nextTier._prevThreshold || 0))
      progressPct += Math.max(0, Math.min(1, partial)) * (100 / totalSegments)
    }

    return {
      enabled: true,
      mode: 'mixed',
      progress_pct: Math.min(progressPct, 100),
      top_message: nextTier?._top_message || (allComplete ? config.progress_bar.all_complete_message : null),
      tiers: allTiers.map((t) => ({
        id: t.id, source: t.source,
        promotion_id: t.promotion_id || null,
        promotion_type: t.promotion_type || null,
        threshold: t.threshold,
        trigger_type: t._trigger_type || t.trigger_type,
        label: t.label, sub_label: t.sub_label, icon_url: t.icon_url,
        state: t.state, ribbon_message: t.ribbon_message || null,
        scope_ref: t._cv != null ? t._scope_ref : null,
      })),
    }
  }

  // Single mode — original logic
  const mode = priceEntries.length > 0 ? 'price' : 'quantity'
  const filtered = mode === 'price' ? priceEntries : qtyEntries
  const merged = mergeCollisions(filtered)
  merged.sort((a, b) => a.threshold - b.threshold)

  const currentValue = mode === 'price' ? adjustedTotal : adjustedQty
  const bar = computeBarState(
    merged,
    currentValue,
    config.progress_bar.all_complete_message,
    moneyFormat,
    decimals
  )
  if (bar && bar.tiers) {
    bar.tiers = orderTiers(bar.tiers, tierOrder)
  }
  return bar
}

/** Get the ribbon message from the next locked bar tier */
export function getRibbonFromBar(bar) {
  if (!bar) return { ribbon_message: null, ribbon_code: null }
  const next = bar.tiers.find((t) => t.state === 'next')
  return {
    ribbon_message: next?.ribbon_message || null,
    ribbon_code: next?.apply_button?.coupon_code || null,
  }
}
