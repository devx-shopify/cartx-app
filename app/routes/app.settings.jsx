import { useState, useEffect, useRef, useCallback } from "react";
import { orderTiers, defaultTierOrder, isDefaultTierOrder, outOfAmountOrder } from "../lib/tier-order.js";
import { useLoaderData, useFetcher, useOutletContext } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { ThemeCopyCard, ThemeSwitcher } from "./app.jsx";
import useConfirm from "../components/useConfirm.jsx";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import {
  loadConfig,
  saveConfig,
  getShopAndTheme,
  getSelectedTheme,
} from "../lib/config.server.js";
import { generateId } from "../lib/helpers.server.js";
import { resolveCollectionSources } from "../lib/collection-products.server.js";
import { markStep } from "../lib/onboarding.server.js";
import TargetingSection from "../components/TargetingSection.jsx";
import VStack from "../components/VStack.jsx";
import { countRules } from "../lib/upsells.server.js";

export const loader = async ({ request }) => {
  const { admin, session } = await authenticate.admin(request);
  const preferred = await getSelectedTheme(session.shop);
  const { shopId, themeId } = await getShopAndTheme(admin, session, preferred);
  const config = await loadConfig(shopId, themeId);

  // Build the bar lineup — all tiers that could appear on the progress bar.
  // Uses the same IDs as bar.server.js so tier_order matches at runtime.
  const lineup = [];
  for (const offer of config.offers) {
    if (!offer.enabled || !offer.bar?.show) continue;
    if (offer.reward?.type === "volume_discount") {
      const tiers = (offer.reward.tiers || []).slice().sort((a, b) => a.quantity - b.quantity);
      for (const tier of tiers) {
        const label = offer.reward.discount_mode === "fixed_total"
          ? `Buy ${tier.quantity} @ ${tier.value}`
          : `Buy ${tier.quantity} get ${tier.value}% off`;
        lineup.push({
          id: offer.id + "_tier_" + tier.quantity,
          source: "volume_discount",
          source_label: "Volume",
          name: offer.name + " — " + label,
          threshold: tier.quantity,
          type: "quantity",
          can_toggle: false,
        });
      }
      continue;
    }
    lineup.push({
      id: offer.id,
      source: "offer",
      source_label: "Offer",
      name: offer.name,
      threshold: offer.trigger.price_threshold || offer.trigger.quantity_threshold,
      type: offer.trigger.price_threshold ? "price" : "quantity",
      can_toggle: false,
    });
  }
  for (const claim of config.claim_gifts) {
    if (!claim.enabled || !claim.bar?.show) continue;
    lineup.push({
      id: claim.id,
      source: "claim_gift",
      source_label: "Claim Gift",
      name: claim.name,
      threshold: claim.trigger.threshold,
      type: claim.trigger.type,
      can_toggle: false,
    });
  }
  for (const m of config.progress_bar.visual_milestones) {
    lineup.push({
      id: m.id,
      source: "milestone",
      source_label: "Milestone",
      name: m.label,
      sub_label: m.sub_label || null,
      threshold: m.trigger.threshold,
      type: m.trigger.type,
      enabled: m.enabled,
      only_this: m.display === "only_this",
      page_only: m.display === "page_only",
      can_toggle: true,
    });
  }

  // Same order the cart uses: the saved tier_order, with anything not in it
  // slotted in by amount (or by amount alone when nothing was reordered).
  const order = config.progress_bar.tier_order || [];

  return {
    progressBar: config.progress_bar,
    upsells: config.upsells,
    upsellRuleCount: await countRules(shopId, themeId),
    bottomRibbon: config.bottom_ribbon,
    crossPageRemoval: config.cross_page_removal_behavior,
    lineup: orderTiers(lineup, order),
  };
};

// "Only this milestone" / "Only this page's promotions" are kept only on
// page-targeted milestones: on "All pages" they would take over every page.
const PAGE_DISPLAYS = ["only_this", "page_only"];
function milestoneDisplay(display, pageHandles) {
  return PAGE_DISPLAYS.includes(display) && !pageHandles.includes("/") ? display : undefined;
}

// Clean a submitted milestone source; resolve a collection's products now so
// the bar can count only its lines (refreshed later by webhooks).
async function milestoneSource(admin, source, warnings) {
  if (!source || typeof source !== "object") return undefined;
  if (source.type === "products") {
    const ids = (source.product_ids || []).map(String).filter(Boolean);
    if (!ids.length) return undefined;
    const products = (source.products || [])
      .filter((p) => p && p.id)
      .map((p) => ({ id: String(p.id), ...(p.title ? { title: String(p.title) } : {}) }));
    return { type: "products", product_ids: ids, ...(products.length ? { products } : {}) };
  }
  if (source.type === "collection" && source.collection_id) {
    const out = { type: "collection", collection_id: String(source.collection_id) };
    if (source.collection_title) out.collection_title = String(source.collection_title);
    warnings.push(...(await resolveCollectionSources(admin, [out])));
    return out;
  }
  return undefined;
}

export const action = async ({ request }) => {
  const { admin, session } = await authenticate.admin(request);
  const preferred = await getSelectedTheme(session.shop);
  const { shopId, themeId } = await getShopAndTheme(admin, session, preferred);
  const config = await loadConfig(shopId, themeId);
  const body = await request.json();
  const warnings = [];

  if (body._action === "add_milestone") {
    const pageHandles = Array.isArray(body.page_handles)
      ? body.page_handles
      : body.page_handles.split(",").map((h) => h.trim()).filter(Boolean);
    config.progress_bar.visual_milestones.push({
      id: generateId(),
      enabled: true,
      trigger: { type: body.trigger_type, threshold: Number(body.threshold) },
      label: body.label,
      sub_label: body.sub_label || undefined,
      top_message: (body.top_message || "").trim() || undefined,
      icon_url: body.icon_url || undefined,
      page_handles: pageHandles,
      page_targets: body.page_targets,
      source: await milestoneSource(admin, body.source, warnings),
      display: milestoneDisplay(body.display, pageHandles),
    });
    await saveConfig(shopId, themeId, config);
    return { ok: true, warnings };
  }
  if (body._action === "delete_milestone") {
    config.progress_bar.visual_milestones = config.progress_bar.visual_milestones.filter((m) => m.id !== body.id);
    await saveConfig(shopId, themeId, config);
    return { ok: true };
  }
  if (body._action === "toggle_milestone") {
    const milestone = config.progress_bar.visual_milestones.find((m) => m.id === body.id);
    if (milestone) milestone.enabled = !milestone.enabled;
    await saveConfig(shopId, themeId, config);
    return { ok: true };
  }
  if (body._action === "edit_milestone") {
    const milestone = config.progress_bar.visual_milestones.find((m) => m.id === body.id);
    if (milestone) {
      milestone.label = body.label;
      milestone.sub_label = body.sub_label || undefined;
      milestone.top_message = (body.top_message || "").trim() || undefined;
      milestone.trigger = { type: body.trigger_type, threshold: Number(body.threshold) };
      milestone.page_handles = Array.isArray(body.page_handles)
        ? body.page_handles
        : body.page_handles.split(",").map((h) => h.trim()).filter(Boolean);
      milestone.page_targets = body.page_targets;
      milestone.source = await milestoneSource(admin, body.source, warnings);
      milestone.display = milestoneDisplay(body.display, milestone.page_handles);
      if (typeof body.icon_url === "string") milestone.icon_url = body.icon_url || undefined;
    }
    await saveConfig(shopId, themeId, config);
    return { ok: true, warnings };
  }

  config.progress_bar.enabled = body.progress_bar_enabled;
  config.progress_bar.all_complete_message = body.all_complete_message;
  if (Array.isArray(body.tier_order)) {
    config.progress_bar.tier_order = body.tier_order.filter((id) => typeof id === "string");
  }

  config.bottom_ribbon = body.bottom_ribbon;
  config.cross_page_removal_behavior = body.cross_page_removal_behavior;

  await saveConfig(shopId, themeId, config);

  // Mark onboarding step
  await markStep(session.shop, "settings_configured");

  return { ok: true };
};

// ── Section header with right-aligned switch ────────────────────

function SectionEnableHeader({ enabled, onChange, label }) {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 12,
        padding: "10px 14px",
        background: "#f6f6f7",
        border: "1px solid var(--s-color-border, #e3e3e3)",
        borderRadius: 10,
      }}
    >
      <s-text variant="bodySm" color="subdued">{enabled ? "Enabled" : "Disabled"} on storefront</s-text>
      <s-switch
        label={label}
        labelAccessibilityVisibility="hidden"
        checked={enabled}
        onChange={(e) => onChange(e.target.checked)}
      />
    </div>
  );
}

// ── Tier row in the lineup list ─────────────────────────────────

const SOURCE_TONE = {
  Offer: "info",
  Volume: "info",
  "Claim Gift": "success",
  Milestone: "attention",
};

function TierRow({
  item,
  index,
  isDragging,
  isOver,
  isEditing,
  onDragStart,
  onDragOver,
  onDragLeave,
  onDrop,
  onDragEnd,
  onToggle,
  onEdit,
  onDelete,
}) {
  const isMilestone = item.source === "milestone";
  const thresholdLabel = item.type === "price" ? `₹${item.threshold}` : `${item.threshold} items`;

  return (
    <div
      draggable={!isEditing}
      onDragStart={onDragStart}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      onDragEnd={onDragEnd}
      style={{
        display: "flex",
        alignItems: "center",
        gap: 12,
        padding: "12px 14px",
        border: isOver
          ? "1px dashed #2c6ecb"
          : "1px solid var(--s-color-border, #e3e3e3)",
        borderRadius: isEditing ? "10px 10px 0 0" : 10,
        borderBottom: isEditing ? "none" : undefined,
        background: "#fff",
        opacity: isDragging ? 0.4 : 1,
        cursor: isEditing ? "default" : "grab",
        userSelect: "none",
      }}
    >
      {/* Drag handle */}
      <div
        aria-hidden="true"
        style={{
          color: "#8c9196",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          flexShrink: 0,
          cursor: isEditing ? "default" : "grab",
        }}
      >
        <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
          <circle cx="5.5" cy="3" r="1.25" />
          <circle cx="10.5" cy="3" r="1.25" />
          <circle cx="5.5" cy="8" r="1.25" />
          <circle cx="10.5" cy="8" r="1.25" />
          <circle cx="5.5" cy="13" r="1.25" />
          <circle cx="10.5" cy="13" r="1.25" />
        </svg>
      </div>

      {/* Position number */}
      <div
        style={{
          fontSize: 12,
          fontWeight: 600,
          color: "#6d7175",
          minWidth: 18,
          textAlign: "center",
          flexShrink: 0,
        }}
      >
        {index + 1}
      </div>

      {/* Title + meta */}
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <s-text fontWeight="medium">{item.name}</s-text>
          {isMilestone && !item.enabled && (
            <s-badge tone="warning">Off</s-badge>
          )}
          {isMilestone && item.only_this && (
            <s-badge tone="info">Only this milestone</s-badge>
          )}
          {isMilestone && item.page_only && (
            <s-badge tone="info">Only this page's promotions</s-badge>
          )}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 4, flexWrap: "wrap" }}>
          <s-badge tone={SOURCE_TONE[item.source_label] || undefined}>{item.source_label}</s-badge>
          <s-text color="subdued" variant="bodySm">{thresholdLabel}</s-text>
          {item.sub_label && (
            <>
              <s-text color="subdued" variant="bodySm">·</s-text>
              <s-text color="subdued" variant="bodySm">{item.sub_label}</s-text>
            </>
          )}
        </div>
      </div>

      {/* Milestone actions */}
      {isMilestone && (
        <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
          <s-switch
            label="Toggle milestone"
            labelAccessibilityVisibility="hidden"
            checked={item.enabled}
            onChange={onToggle}
          />
          <s-button
            variant="tertiary"
            icon="edit"
            accessibilityLabel={`${isEditing ? "Close" : "Edit"} milestone ${item.name}`}
            onClick={onEdit}
          />
          <s-button
            variant="tertiary"
            tone="critical"
            icon="delete"
            accessibilityLabel={`Delete milestone ${item.name}`}
            onClick={onDelete}
          />
        </div>
      )}
    </div>
  );
}

// ── Milestone form fields ───────────────────────────────────────

function MilestoneFormFields({ initial, onSubmit, onCancel, submitting, submitLabel }) {
  const [label, setLabel] = useState(initial?.label ?? "");
  const [subLabel, setSubLabel] = useState(initial?.sub_label ?? "");
  const [topMessage, setTopMessage] = useState(initial?.top_message ?? "");
  const [triggerType, setTriggerType] = useState(initial?.trigger?.type ?? "price");
  const [threshold, setThreshold] = useState(String(initial?.trigger?.threshold ?? ""));
  const [pageHandles, setPageHandles] = useState(initial?.page_handles?.length ? initial.page_handles : ["/"]);
  const [pageTargets, setPageTargets] = useState(initial?.page_targets);
  const [display, setDisplay] = useState(
    PAGE_DISPLAYS.includes(initial?.display) ? initial.display : "with_others",
  );
  const allPages = pageHandles.includes("/");
  // What counts toward the threshold: whole cart, chosen products, or a collection.
  const [sourceType, setSourceType] = useState(initial?.source?.type ?? "cart");
  const [sourceProducts, setSourceProducts] = useState(
    initial?.source?.products ??
      (initial?.source?.product_ids || []).map((id) => ({ id })),
  );
  const [collection, setCollection] = useState(
    initial?.source?.collection_id
      ? { id: initial.source.collection_id, title: initial.source.collection_title || "" }
      : null,
  );

  async function pickSourceProducts() {
    const selection = await shopify.resourcePicker({
      type: "product",
      multiple: true,
      action: "select",
      filter: { variants: false },
      selectionIds: sourceProducts.map((p) => ({
        id: String(p.id).startsWith("gid://") ? p.id : `gid://shopify/Product/${p.id}`,
      })),
    });
    if (selection) {
      setSourceProducts(selection.map((p) => ({ id: String(p.id).split("/").pop(), title: p.title })));
    }
  }
  async function pickSourceCollection() {
    const selection = await shopify.resourcePicker({ type: "collection", multiple: false, action: "select" });
    if (selection?.[0]) setCollection({ id: selection[0].id, title: selection[0].title || "" });
  }

  function buildSource() {
    if (sourceType === "products" && sourceProducts.length) {
      return { type: "products", product_ids: sourceProducts.map((p) => p.id), products: sourceProducts };
    }
    if (sourceType === "collection" && collection) {
      return { type: "collection", collection_id: collection.id, collection_title: collection.title || undefined };
    }
    return undefined;
  }

  function handleSubmit() {
    if (!label.trim() || !threshold) return;
    if (!Array.isArray(pageHandles) || pageHandles.length === 0) return;
    onSubmit({
      label,
      sub_label: subLabel,
      top_message: topMessage,
      trigger_type: triggerType,
      threshold,
      page_handles: pageHandles,
      page_targets: pageTargets,
      display: allPages ? "with_others" : display,
      source: buildSource(),
    });
  }

  return (
    <div style={{ padding: "16px 0 0" }}>
      <VStack gap={400}>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16 }}>
          <s-text-field label="Label" value={label} onInput={(e) => setLabel(e.target.value)} placeholder="Free Shipping" />
          <s-text-field label="Sub label" value={subLabel} onInput={(e) => setSubLabel(e.target.value)} />
        </div>
        <s-text-field
          label="Top message"
          value={topMessage}
          onInput={(e) => setTopMessage(e.target.value)}
          placeholder={triggerType === "quantity" ? "Add [[ qty ]] more to get Buy 1 Get 1" : "Add [[ price ]] more to unlock free shipping"}
          details="Shown above the bar while this is the next goal. [[ qty ]] = items still needed, [[ price ]] = amount still needed. Leave empty for no message."
        />
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16 }}>
          <s-select label="Trigger type" value={triggerType} onChange={(e) => setTriggerType(e.target.value)}>
            <s-option value="price">Price</s-option>
            <s-option value="quantity">Quantity</s-option>
          </s-select>
          <s-number-field label="Threshold" value={String(threshold)} onInput={(e) => setThreshold(e.target.value)} />
        </div>
        <s-select
          label="Counts toward this milestone"
          value={sourceType}
          onChange={(e) => setSourceType(e.target.value)}
          details={
            sourceType === "cart"
              ? "Everything in the cart, after discounts (free gifts excluded)."
              : "Only these items count toward the threshold, after discounts (free gifts excluded)."
          }
        >
          <s-option value="cart">Entire cart</s-option>
          <s-option value="products">Specific products</s-option>
          <s-option value="collection">A collection</s-option>
        </s-select>
        {sourceType === "products" && (
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <s-button onClick={pickSourceProducts}>Select products</s-button>
            {sourceProducts.length > 0 && (
              <s-text color="subdued">
                {sourceProducts.length === 1
                  ? sourceProducts[0].title || "1 product"
                  : `${sourceProducts.length} products`}
              </s-text>
            )}
          </div>
        )}
        {sourceType === "collection" && (
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <s-button onClick={pickSourceCollection}>Select collection</s-button>
            {collection && <s-badge tone="success">{collection.title || "Collection selected"}</s-badge>}
          </div>
        )}
        <TargetingSection
          pageHandles={pageHandles}
          pageTargets={pageTargets}
          onChange={({ page_handles, page_targets }) => { setPageHandles(page_handles); setPageTargets(page_targets); }}
          heading="Milestone targeting"
        />
        <s-select
          label="Display"
          value={allPages ? "with_others" : display}
          onChange={(e) => setDisplay(e.target.value)}
          details={
            allPages
              ? "Target specific pages to show only this milestone there."
              : display === "only_this"
                ? "On its pages the bar shows only this milestone, and gift offers and claim gifts pause there. Gifts already in the cart stay."
                : display === "page_only"
                  ? "On its pages the bar shows every milestone, offer and claim gift targeted at that page. \"All pages\" ones are hidden there and their gifts pause. Gifts already in the cart stay."
                  : "Shown together with the other milestones on its pages."
          }
          {...(allPages ? { disabled: true } : {})}
        >
          <s-option value="with_others">With other milestones</s-option>
          <s-option value="only_this">Only this milestone</s-option>
          <s-option value="page_only">Only this page's promotions</s-option>
        </s-select>
        <div style={{ display: "flex", gap: 8 }}>
          <s-button variant="primary" onClick={handleSubmit} {...(submitting ? { disabled: true } : {})}>
            {submitLabel ?? "Save"}
          </s-button>
          <s-button variant="tertiary" onClick={onCancel}>Cancel</s-button>
        </div>
      </VStack>
    </div>
  );
}

function MilestoneForm({ onAdd, submitting }) {
  const [open, setOpen] = useState(false);
  if (!open) {
    return (
      <s-button onClick={() => setOpen(true)}>Add visual milestone</s-button>
    );
  }
  return (
    <MilestoneFormFields
      onSubmit={(data) => {
        onAdd({ _action: "add_milestone", ...data });
        setOpen(false);
      }}
      onCancel={() => setOpen(false)}
      submitting={submitting}
      submitLabel="Add milestone"
    />
  );
}

// ── Main settings page ─────────────────────────────────────────

export default function Settings() {
  const data = useLoaderData();
  const fetcher = useFetcher();
  const { themes, activeThemeId, mainThemeId } = useOutletContext();
  const shopify = useAppBridge();
  const submitting = fetcher.state !== "idle";
  const [confirmFn, confirmModal] = useConfirm();

  const [pbEnabled, setPbEnabled] = useState(data.progressBar.enabled);
  const [allCompleteMessage, setAllCompleteMessage] = useState(data.progressBar.all_complete_message);
  const [lineup, setLineup] = useState(data.lineup);
  const [dragId, setDragId] = useState(null);
  const [dragOverId, setDragOverId] = useState(null);
  const [editingId, setEditingId] = useState(null);
  const [ribbonEnabled, setRibbonEnabled] = useState(data.bottomRibbon.enabled);
  const [oosOverride, setOosOverride] = useState(data.bottomRibbon.oos_message_override ?? "");
  const [crossPageBehavior, setCrossPageBehavior] = useState(data.crossPageRemoval);
  const [dirty, setDirty] = useState(false);

  // Snapshot of the loader-side "saved" state used to compute the dirty flag.
  // Re-snapshots whenever loader data changes (after a revalidation).
  const snapshot = useCallback(() => ({
    pbEnabled: data.progressBar.enabled,
    allCompleteMessage: data.progressBar.all_complete_message,
    tierOrder: data.lineup.map((t) => t.id).join(","),
    ribbonEnabled: data.bottomRibbon.enabled,
    oosOverride: data.bottomRibbon.oos_message_override ?? "",
    crossPageBehavior: data.crossPageRemoval,
  }), [data]);
  const initialRef = useRef(snapshot());

  // Sync local lineup + snapshot whenever loader data changes (after revalidation).
  useEffect(() => {
    setLineup((prev) => {
      const incomingById = new Map(data.lineup.map((t) => [t.id, t]));
      const kept = prev
        .filter((t) => incomingById.has(t.id))
        .map((t) => incomingById.get(t.id));
      const existingIds = new Set(kept.map((t) => t.id));
      const added = data.lineup.filter((t) => !existingIds.has(t.id));
      return added.length ? orderTiers([...kept, ...added], kept.map((t) => t.id)) : kept;
    });
    initialRef.current = snapshot();
  }, [data, snapshot]);

  // Compute dirty by diffing every tracked field against the snapshot.
  useEffect(() => {
    const init = initialRef.current;
    const currentTierOrder = lineup.map((t) => t.id).join(",");
    setDirty(
      pbEnabled !== init.pbEnabled ||
      allCompleteMessage !== init.allCompleteMessage ||
      currentTierOrder !== init.tierOrder ||
      ribbonEnabled !== init.ribbonEnabled ||
      oosOverride !== init.oosOverride ||
      crossPageBehavior !== init.crossPageBehavior
    );
  }, [pbEnabled, allCompleteMessage, lineup, ribbonEnabled, oosOverride, crossPageBehavior, data]);

  useEffect(() => {
    if (fetcher.data?.ok) {
      const w = fetcher.data.warnings || [];
      shopify.toast.show(w.length ? w[0] : "Settings saved", w.length ? { isError: true, duration: 8000 } : undefined);
    }
  }, [fetcher.data, shopify]);

  function handleSave() {
    const payload = {
      progress_bar_enabled: pbEnabled,
      all_complete_message: allCompleteMessage,
      bottom_ribbon: { enabled: ribbonEnabled, oos_message_override: oosOverride || "" },
      cross_page_removal_behavior: crossPageBehavior,
      // An order that matches the default is saved as "no manual order", so
      // milestones added later keep falling into place by amount.
      tier_order: isDefaultTierOrder(lineup) ? [] : lineup.map((t) => t.id),
    };
    fetcher.submit(JSON.stringify(payload), { method: "POST", encType: "application/json" });
  }

  function handleDiscard() {
    setPbEnabled(data.progressBar.enabled);
    setAllCompleteMessage(data.progressBar.all_complete_message);
    setLineup(data.lineup);
    setRibbonEnabled(data.bottomRibbon.enabled);
    setOosOverride(data.bottomRibbon.oos_message_override ?? "");
    setCrossPageBehavior(data.crossPageRemoval);
    setEditingId(null);
  }

  // Save bar show/hide
  useEffect(() => {
    const el = document.getElementById("settings-save-bar");
    if (!el) return;
    if (dirty) el.show();
    else el.hide();
  }, [dirty]);

  function addMilestone(milestoneData) {
    fetcher.submit(JSON.stringify(milestoneData), { method: "POST", encType: "application/json" });
  }

  function editMilestone(id, milestoneData) {
    fetcher.submit(
      JSON.stringify({ _action: "edit_milestone", id, ...milestoneData }),
      { method: "POST", encType: "application/json" }
    );
    setEditingId(null);
  }

  function milestoneAction(actionName, id) {
    fetcher.submit(JSON.stringify({ _action: actionName, id }), { method: "POST", encType: "application/json" });
  }

  async function handleDeleteMilestone(milestone) {
    const yes = await confirmFn({ title: "Delete milestone", message: `Are you sure you want to delete "${milestone.label}"? This action cannot be undone.`, confirmLabel: "Delete", destructive: true });
    if (!yes) return;
    milestoneAction("delete_milestone", milestone.id);
  }

  function handleDragStart(e, id) {
    setDragId(id);
    e.dataTransfer.effectAllowed = "move";
    try { e.dataTransfer.setData("text/plain", id); } catch (_) { /* Safari */ }
  }
  function handleDragOver(e, id) {
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    if (dragOverId !== id) setDragOverId(id);
  }
  function handleDrop(e, dropId) {
    e.preventDefault();
    if (dragId && dragId !== dropId) {
      const ids = lineup.map((x) => x.id);
      const from = ids.indexOf(dragId);
      const to = ids.indexOf(dropId);
      if (from !== -1 && to !== -1) {
        const next = lineup.slice();
        const [moved] = next.splice(from, 1);
        next.splice(to, 0, moved);
        setLineup(next);
      }
    }
    setDragId(null);
    setDragOverId(null);
  }
  function handleDragEnd() { setDragId(null); setDragOverId(null); }

  const lineupIsDefault = isDefaultTierOrder(lineup);
  const reversed = outOfAmountOrder(lineup);
  const amountLabel = (t) => (t.type === "price" ? `₹${t.threshold}` : `${t.threshold} items`);

  return (
    <>
      <ui-save-bar id="settings-save-bar">
        <button variant="primary" id="settings-save" onClick={handleSave} {...(submitting ? { disabled: true } : {})}></button>
        <button id="settings-discard" onClick={handleDiscard}></button>
      </ui-save-bar>

      <s-page heading="Settings">
        <div style={{ maxWidth: 820, margin: "0 auto", display: "flex", flexDirection: "column", gap: 16 }}>
          <div style={{ display: "flex", justifyContent: "flex-end" }}>
            <ThemeSwitcher themes={themes} activeThemeId={activeThemeId} mainThemeId={mainThemeId} />
          </div>

          {/* ── Progress Bar ─────────────────────────────── */}
          <s-section
            heading="Progress bar"
            description="Show milestones that customers unlock as they add items to cart."
          >
            <VStack gap={400}>
              <SectionEnableHeader enabled={pbEnabled} onChange={setPbEnabled} label="Progress bar enabled" />

              <s-text-field
                label="All tiers complete message"
                value={allCompleteMessage}
                onInput={(e) => setAllCompleteMessage(e.target.value)}
                placeholder="You unlocked all rewards!"
                details="Shown above the bar when every milestone has been reached. Use **double asterisks** for bold text."
              />

              {lineup.length > 0 && (
                <VStack gap={300}>
                  <div>
                    <s-text fontWeight="semibold">Bar tier order</s-text>
                    <div style={{ marginTop: 2 }}>
                      <s-text color="subdued" variant="bodySm">
                        Ordered by trigger amount. Drag to reorder. Activation is still based on each tier's threshold — only the visual position changes.
                      </s-text>
                    </div>
                  </div>
                  {reversed.length > 0 && (
                    <s-banner tone="info">
                      {amountLabel(reversed[0][0])} is placed before {amountLabel(reversed[0][1])}. Customers will see a
                      reached milestone after one that isn&apos;t reached yet. Reset to sort by amount.
                    </s-banner>
                  )}
                  <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    {lineup.map((item, i) => {
                      const isMilestone = item.source === "milestone";
                      const isEditing = editingId === item.id;
                      const fullMilestone = isMilestone
                        ? data.progressBar.visual_milestones.find((m) => m.id === item.id)
                        : null;
                      return (
                        <div key={item.id}>
                          <TierRow
                            item={item}
                            index={i}
                            isDragging={dragId === item.id}
                            isOver={dragOverId === item.id && dragId && dragId !== item.id}
                            isEditing={isEditing}
                            onDragStart={(e) => handleDragStart(e, item.id)}
                            onDragOver={(e) => handleDragOver(e, item.id)}
                            onDragLeave={() => { if (dragOverId === item.id) setDragOverId(null); }}
                            onDrop={(e) => handleDrop(e, item.id)}
                            onDragEnd={handleDragEnd}
                            onToggle={() => milestoneAction("toggle_milestone", item.id)}
                            onEdit={() => setEditingId(isEditing ? null : item.id)}
                            onDelete={() => handleDeleteMilestone({ id: item.id, label: item.name })}
                          />
                          {isEditing && fullMilestone && (
                            <div
                              style={{
                                padding: "0 14px 16px",
                                border: "1px solid var(--s-color-border, #e3e3e3)",
                                borderTop: "none",
                                borderRadius: "0 0 10px 10px",
                                background: "#fff",
                              }}
                            >
                              <MilestoneFormFields
                                initial={fullMilestone}
                                onSubmit={(d) => editMilestone(item.id, d)}
                                onCancel={() => setEditingId(null)}
                                submitting={submitting}
                                submitLabel="Update milestone"
                              />
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </VStack>
              )}

              {lineup.length > 1 && !lineupIsDefault && (
                <div>
                  <s-button variant="tertiary" onClick={() => setLineup(defaultTierOrder(lineup))}>
                    Reset to default order
                  </s-button>
                </div>
              )}

              <MilestoneForm onAdd={addMilestone} submitting={submitting} />
            </VStack>
          </s-section>

          {/* ── Upsells ──────────────────────────────────── */}
          <s-section
            heading="Upsells"
            description="Suggest products inside the cart drawer to increase order value."
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
              <s-stack direction="inline" gap="small" alignItems="center">
                <s-badge tone={data.upsells.enabled ? "success" : "warning"}>{data.upsells.enabled ? "Enabled" : "Disabled"}</s-badge>
                <s-text color="subdued">
                  {data.upsells.mode === "cart_based" ? "Based on cart contents" : "Same products for every cart"}
                  {" · "}{data.upsellRuleCount} product {data.upsellRuleCount === 1 ? "rule" : "rules"}
                  {" · "}{(data.upsells.products || []).length} default {(data.upsells.products || []).length === 1 ? "product" : "products"}
                </s-text>
              </s-stack>
              <s-button href="/app/upsells">Manage upsells</s-button>
            </div>
          </s-section>

          {/* ── Bottom Ribbon ───────────────────────────── */}
          <s-section
            heading="Bottom ribbon"
            description="Sticky banner shown at the bottom of the drawer (e.g. for the next unlock or out-of-stock messages)."
          >
            <VStack gap={400}>
              <SectionEnableHeader enabled={ribbonEnabled} onChange={setRibbonEnabled} label="Bottom ribbon enabled" />
              <s-text-field
                label="Out-of-stock message override"
                value={oosOverride}
                onInput={(e) => setOosOverride(e.target.value)}
                placeholder="This item is currently out of stock"
                details="Leave empty to use the default message."
              />
            </VStack>
          </s-section>

          {/* ── Behavior ────────────────────────────────── */}
          <s-section
            heading="Behavior"
            description="Fine-tune how the cart drawer behaves between pages."
          >
            <s-select
              label="Cross-page gift removal"
              value={crossPageBehavior}
              onChange={(e) => setCrossPageBehavior(e.target.value)}
              details="What happens to auto-added gifts when a customer leaves the page where the offer was active. Claimed items are never removed."
            >
              <s-option value="silent">Remove silently</s-option>
              <s-option value="notice">Show a notice</s-option>
              <s-option value="modal">Show a confirmation modal</s-option>
            </s-select>
          </s-section>

          {/* ── Copy from another theme ─────────────────── */}
          <ThemeCopyCard themes={themes} activeThemeId={activeThemeId} mainThemeId={mainThemeId} />

        </div>
        {confirmModal}
      </s-page>
    </>
  );
}

export const headers = (headersArgs) => {
  return boundary.headers(headersArgs);
};
