import { createHmac, timingSafeEqual } from "crypto";
import { EvaluateCartRequestSchema } from "../lib/schemas.js";
import { checkProxyRateLimit, proxyClientKey } from "../lib/rate-limit.server.js";
import { loadConfig, normalizeThemeId } from "../lib/config.server.js";
import { buildUpsellsPayload } from "../lib/upsells.server.js";
import { loadStorefrontToken } from "../lib/storefront-token.server.js";
import { adjustedTotal, adjustedQty, isFrozenPage, computeTotalSavings } from "../lib/helpers.server.js";
import { evaluateOffers } from "../lib/evaluate/triggers.server.js";
import { buildBar, getRibbonFromBar } from "../lib/evaluate/bar.server.js";
import { offersPausedOnPage, pausedOnPage, sectionShownOnPage } from "../lib/page-target.js";
import { resolveAvailableCoupons } from "../lib/evaluate/coupons.server.js";
import { resolveClaimGifts } from "../lib/evaluate/claims.server.js";
import { loadUpsellAddRates } from "../lib/upsell-stats.server.js";
import { sellableConfig } from "../lib/evaluate/sellable.server.js";

function verifyProxyHmac(requestUrl) {
  const secret = process.env.SHOPIFY_API_SECRET;
  if (!secret) return false;

  const params = new URL(requestUrl).searchParams;
  const signature = params.get("signature");
  if (!signature) return false;

  const pairs = [];
  for (const [key, value] of params.entries()) {
    if (key !== "signature") {
      pairs.push(`${key}=${value}`);
    }
  }
  pairs.sort();
  const message = pairs.join("");
  const computed = createHmac("sha256", secret).update(message).digest("hex");
  try {
    return timingSafeEqual(
      Buffer.from(computed, "hex"),
      Buffer.from(signature, "hex")
    );
  } catch {
    return false;
  }
}

// GET — Shopify proxy health check
export const loader = async () => {
  return new Response("OK", { status: 200 });
};

export const action = async ({ request }) => {
  if (!verifyProxyHmac(request.url)) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400 });
  }

  // shop MUST come from the Shopify-signed query param — it is covered by the
  // HMAC verified above. Never fall back to a client-supplied body field, or a
  // caller could read another shop's config/storefront token under a valid
  // signature and rotate the value to evade rate limiting.
  const url = new URL(request.url);
  const shopId = url.searchParams.get("shop");
  const themeId = body.theme_id;

  if (!shopId || !themeId) {
    return Response.json({ error: "Missing shop or theme_id" }, { status: 400 });
  }

  // Per shopper (cart token, else IP) with a store-wide ceiling. A single
  // per-shop bucket capped the WHOLE store at 120/min and starved the bar on
  // busy stores (Just Herbs, Dec 2026).
  const rateResult = checkProxyRateLimit(
    "eval",
    shopId,
    proxyClientKey(request, body && body.cart && body.cart.token),
  );
  if (!rateResult.allowed) {
    return Response.json(
      { error: "Rate limit exceeded", retry_after: rateResult.retryAfter },
      { status: 429, headers: { "Retry-After": String(rateResult.retryAfter || 1) } },
    );
  }

  const parsed = EvaluateCartRequestSchema.safeParse({
    ...body,
    shop_id: shopId,
    theme_id: String(themeId),
  });

  if (!parsed.success) {
    return Response.json(
      { error: "Validation failed", details: parsed.error.flatten() },
      { status: 400 }
    );
  }

  const { cart, page, customer, money_format: moneyFormat } = parsed.data;

  if (isFrozenPage(page)) {
    return Response.json({
      frozen: true,
      to_add: [],
      to_remove: [],
      offer_displays: [],
      bar: null,
      ribbon_message: null,
      oos_message: null,
      applied_coupons: [],
      available_coupons: [],
      claim_gifts: null,
      upsells: null,
      total_savings: 0,
    });
  }

  let config;
  try {
    // Gifts and upsells whose product is draft / archived / off the Online
    // Store are dropped here, so the drawer never offers something
    // /cart/add.js will reject.
    config = sellableConfig(await loadConfig(shopId, themeId));
  } catch (err) {
    console.error('[cartx] loadConfig error:', err);
    return Response.json({ error: "Config load failed" }, { status: 500 });
  }

  const cartItems = cart.items || [];
  const adjTotal = adjustedTotal(cartItems);
  const adjQty = adjustedQty(cartItems);

  // Only pay for the analytics read when a shop actually ranks by performance.
  const upsellAddRates = config.upsells?.strategies?.performance?.enabled
    ? await loadUpsellAddRates(shopId)
    : {};

  let offerResult, bar, ribbon_message, availableCoupons, claimGifts;
  try {
    // "Only this milestone" custom milestone on this page → gift offers and
    // claim gifts pause here (the bar shows only that milestone). "Only this
    // page's promotions" → only the ones not targeted at this page pause.
    const paused = offersPausedOnPage(config, page, customer);
    const isPaused = pausedOnPage(config, page, customer);
    offerResult = evaluateOffers(config.offers || [], cart, adjTotal, adjQty, page, customer, { paused: isPaused });
    bar = buildBar(config, page, adjTotal, adjQty, moneyFormat, customer, cart.items);
    ({ ribbon_message } = getRibbonFromBar(bar));
    availableCoupons = resolveAvailableCoupons(config.coupons || [], cart, page, customer);
    claimGifts = paused ? null : resolveClaimGifts((config.claim_gifts || []).filter((c) => !isPaused(c)), cart, adjTotal, adjQty, page, customer);
  } catch (err) {
    console.error('[cartx] Evaluate pipeline error:', err);
    return Response.json({ error: "Evaluation failed" }, { status: 500 });
  }

  // Remove claimed items whose threshold is no longer met
  const claimRemovals = [];
  for (const item of cartItems) {
    if (
      item.properties?.['_claimed'] !== 'true' &&
      item.properties?.['_cartmax_claim'] !== 'true'
    ) continue;
    const claimId = item.properties?.['_offer_id'];
    if (!claimId) continue;
    const rule = (config.claim_gifts || []).find((g) => g.id === claimId && g.enabled);
    if (!rule) {
      claimRemovals.push(item.key);
      continue;
    }
    const currentValue = rule.trigger.type === 'price' ? adjTotal : adjQty;
    if (currentValue < rule.trigger.threshold) {
      claimRemovals.push(item.key);
    }
  }

  const oosMessage =
    config.bottom_ribbon.enabled
      ? config.bottom_ribbon.oos_message_override || null
      : null;

  const totalSavings = computeTotalSavings(cart);

  // The storefront token is optional (the drawer falls back to AJAX when it's
  // null). A mint/DB hiccup must never take down the whole evaluate-cart
  // response — guard it so a failure degrades to null instead of a 500.
  let storefrontToken = null;
  try {
    storefrontToken = await loadStorefrontToken(shopId);
  } catch (err) {
    console.error('[cartx] loadStorefrontToken error:', err);
  }

  // Upsells never fail the whole response: on a DB hiccup the drawer just
  // renders without them.
  // "Show on" hides upsells on chosen pages: skip the DB work there too.
  let upsells = null;
  if (config.upsells?.enabled && sectionShownOnPage(config.upsells.show_on, page)) {
    try {
      upsells = await buildUpsellsPayload({
        shopId,
        themeId: normalizeThemeId(String(themeId)),
        upsells: config.upsells,
        items: cartItems,
        bar,
        addRates: upsellAddRates,
      });
    } catch (err) {
      console.error('[cartx] upsells payload error:', err);
    }
  }

  // Build lightweight config for client-side caching
  const clientConfig = {
    offers: (config.offers || []).filter((o) => o.enabled).map((o) => ({
      id: o.id,
      // `source` drives product/collection-presence triggers (e.g. a product-page
      // gift with an empty `trigger: {}`). The client's local eval reconciles gifts
      // on the AJAX cart, so without `source` it can't reproduce the server's
      // product-presence trigger and the gift is never added. See rules.js.
      source: o.source,
      trigger: o.trigger,
      reward: { type: o.reward.type, gift_variants: o.reward.gift_variants, gift_variant_data: o.reward.gift_variant_data, quantity_per_variant: o.reward.quantity_per_variant, add_mode: o.reward.add_mode, tiers: o.reward.tiers, discount_mode: o.reward.discount_mode },
      page_handles: o.page_handles,
      bar: o.bar,
      // enabled + customer_tags let the drawer's shared bar builder
      // (app/lib/progress-bar.js) pick exactly the server's milestones.
      enabled: true,
      customer_tags: o.customer_tags,
    })),
    // Minimal claim-gift data (id + trigger) so the drawer's local eval can pull
    // a claimed freebie the instant the cart drops below its threshold — same as
    // it does for offer gifts. Without this the client cache has no claim rules
    // and a stranded claim gift can leave a zero-total cart.
    // bar/page_handles/customer_tags feed the drawer's instant progress bar,
    // so claim milestones are drawn at once instead of popping in later.
    claim_gifts: (config.claim_gifts || []).filter((g) => g.enabled).map((g) => ({
      id: g.id,
      trigger: g.trigger,
      enabled: true,
      page_handles: g.page_handles,
      customer_tags: g.customer_tags,
      bar: g.bar,
    })),
    progress_bar: config.progress_bar,
    money_format: moneyFormat || '',
    drawer: { layout: { price_decimals: config.drawer?.layout?.price_decimals } },
    // Storefront GraphQL cart (Phase A): public token (app-minted) + pinned API
    // version. Null until minted (drawer falls back to AJAX; flag off anyway).
    storefront_token: storefrontToken,
    storefront_api_version: '2026-01',
  };

  return Response.json({
    frozen: false,
    to_add: offerResult.to_add,
    to_remove: [...(offerResult.to_remove || []), ...claimRemovals],
    offer_displays: offerResult.to_display || [],
    bar,
    ribbon_message,
    oos_message: oosMessage,
    available_coupons: availableCoupons,
    claim_gifts: claimGifts,
    total_savings: totalSavings,
    volume_discounts: offerResult.volume_discounts || [],
    _config: clientConfig,
    drawer: config.drawer,
    upsells,
  });
};
