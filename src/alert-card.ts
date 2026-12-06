/**
 * Alert-card payload builder for the MCP Apps (SEP-1865) UI surface.
 *
 * datto_get_alert results get a normalized `_card` object attached (see
 * mcp-server.ts) that the ui:// alert card renders from. The card is
 * progressive enhancement: normalization is best-effort, and a null return
 * simply means the host renders no card while the JSON payload is unchanged.
 */

import { ALERT_CONTEXT_TYPES, type Alert } from "@wyre-ai/node-datto-rmm";

export const ALERT_CARD_RESOURCE_URI = "ui://datto-rmm/alert-card.html";

/** MCP Apps resource MIME (RESOURCE_MIME_TYPE in @modelcontextprotocol/ext-apps). */
export const MCP_APP_RESOURCE_MIME = "text/html;profile=mcp-app";

/**
 * Tool `_meta` advertising the card. Carries both the canonical flat key
 * (RESOURCE_URI_META_KEY in ext-apps) and the nested form ext-apps'
 * registerAppTool emits, so any MCP Apps host revision finds it.
 */
export const ALERT_CARD_META = {
  "ui/resourceUri": ALERT_CARD_RESOURCE_URI,
  ui: { resourceUri: ALERT_CARD_RESOURCE_URI },
} as const;

/**
 * Appended to a card tool result as a SECOND text item, outside the
 * untrusted-data wrapper, when a `_card` was attached. Hosts that render the
 * card otherwise see the model restate every field in a table under it.
 */
export const CARD_MODEL_NOTE =
  "Display note: in clients that support MCP Apps cards, this result is also shown to the user as an interactive card with the fields above. If the card is shown, do not restate its fields or put them in a table. Reply with a short summary of what needs attention and anything the card does not make obvious. If the user asks for the details, give them.";

const CARD_LINK_NOTE =
  " Also give the user the link below as a markdown link in your reply, using the device name from the result as the link text.";

/**
 * The server-authored note. With a link, the note gains a `Link: <url>` line.
 * The link must come from safeRmmDeviceLink, which rebuilds it from validated
 * parts, because this text sits OUTSIDE the untrusted-content wrapper.
 */
export function cardModelNote(link?: string): string {
  return link ? `${CARD_MODEL_NOTE}${CARD_LINK_NOTE}\nLink: ${link}` : CARD_MODEL_NOTE;
}

const CARD_URL_MAX_LENGTH = 300;
const RMM_DEVICE_LINK =
  /^https:\/\/([a-z0-9-]+\.(?:rmm\.datto\.com|centrastage\.net))\/device\/(\d{1,18})$/;

/**
 * Build the model-visible device link from a Datto RMM device URL. Matches the
 * raw string (no URL parsing, which silently strips newlines and normalises
 * slashes) against exactly https://<datto host>/device/<digits>, then
 * reconstructs it from the captured host and id. Anything else (query,
 * fragment, extra segments, userinfo, port, encoding, whitespace) gives
 * undefined and no link.
 */
export function safeRmmDeviceLink(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.length > CARD_URL_MAX_LENGTH) return undefined;
  const m = RMM_DEVICE_LINK.exec(raw);
  return m ? `https://${m[1]}/device/${m[2]}` : undefined;
}

/** Mirror of AlertCard in ui/alert-card.ts — keep in sync. */
export interface AlertCard {
  alertUid: string;
  title: string;
  message?: string;
  priority?: string;
  status?: string;
  device?: string;
  site?: string;
  category?: string;
  createdAt?: string;
  resolvedBy?: string;
  /** Datto ticket number, when the alert raised one. */
  ticket?: string;
  /** Monitor sample values from alertContext.samples (label → value). */
  details?: Array<{ label: string; value: string }>;
  /** Datto RMM web page for the alert's device (alerts have no page of their own). */
  /** True while the alert is unresolved — drives the "Resolve alert" button. */
  canResolve: boolean;
}

/** Brand overrides injected into the card as `window.__BRAND__`. */
export interface CardBrand {
  name?: string;
  logoUrl?: string;
  primaryColor?: string;
  accentColor?: string;
  bg?: string;
  text?: string;
}

/** The comment marker in ui/index.html that serve-time injection replaces. */
const BRAND_INJECT_MARKER = /<!-- BRAND_INJECT:[\s\S]*?-->/;

/**
 * Replace the card's BRAND_INJECT comment with a `window.__BRAND__` script.
 * The card ships neutral; this is the customization mechanism. An empty
 * brand returns the HTML unchanged. `<` is escaped so brand values can
 * never break out of the injected script tag.
 */
export function applyBrandInjection(html: string, brand: CardBrand): string {
  const entries = Object.entries(brand).filter(
    ([, value]) => typeof value === "string" && value !== ""
  );
  if (entries.length === 0) return html;
  const json = JSON.stringify(Object.fromEntries(entries)).replace(/</g, "\\u003c");
  return html.replace(BRAND_INJECT_MARKER, `<script>window.__BRAND__=${json}</script>`);
}

/**
 * Resolve brand overrides from MCP_BRAND_* environment variables. Returns
 * an empty brand (HTML served unchanged) when none are set, or on runtimes
 * without `process.env` (e.g. Cloudflare Workers without nodejs_compat).
 */
export function brandFromEnv(): CardBrand {
  if (typeof process === "undefined" || !process.env) return {};
  const env = process.env;
  const brand: CardBrand = {};
  if (env.MCP_BRAND_NAME) brand.name = env.MCP_BRAND_NAME;
  if (env.MCP_BRAND_LOGO_URL) brand.logoUrl = env.MCP_BRAND_LOGO_URL;
  if (env.MCP_BRAND_PRIMARY_COLOR) brand.primaryColor = env.MCP_BRAND_PRIMARY_COLOR;
  if (env.MCP_BRAND_ACCENT_COLOR) brand.accentColor = env.MCP_BRAND_ACCENT_COLOR;
  if (env.MCP_BRAND_BG) brand.bg = env.MCP_BRAND_BG;
  if (env.MCP_BRAND_TEXT) brand.text = env.MCP_BRAND_TEXT;
  return brand;
}

const CARD_MESSAGE_MAX_LENGTH = 500;
const CARD_DETAIL_MAX = 8;
const CARD_DETAIL_VALUE_MAX_LENGTH = 200;

/**
 * Fields the live Datto RMM v2 API returns on an alert that the SDK's Alert
 * type does not declare (the SDK type is a guessed spec). The real payload
 * puts device and site under alertSourceInfo, the text in `diagnostics`, the
 * creation time in `timestamp`, and resolution in `resolved`/`resolvedOn`.
 * The SDK's names stay as fallbacks.
 */
interface LiveAlertFields {
  alertSourceInfo?: { deviceName?: unknown; siteName?: unknown } | null;
  diagnostics?: unknown;
  timestamp?: unknown;
  resolved?: unknown;
  resolvedOn?: unknown;
  ticketNumber?: unknown;
}

function nonEmpty(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function toIso(value: unknown): string | undefined {
  if (typeof value !== "number") return undefined;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

/** Scalar monitor samples from alertContext.samples, capped in count and length. */
function sampleDetails(context: unknown): AlertCard["details"] {
  const samples = (context as { samples?: unknown } | null | undefined)?.samples;
  if (!samples || typeof samples !== "object" || Array.isArray(samples)) return undefined;
  const details: Array<{ label: string; value: string }> = [];
  for (const [label, raw] of Object.entries(samples as Record<string, unknown>)) {
    if (details.length >= CARD_DETAIL_MAX) break;
    if (typeof raw !== "string" && typeof raw !== "number" && typeof raw !== "boolean") continue;
    const value = String(raw).trim();
    if (value === "") continue;
    details.push({ label, value: value.slice(0, CARD_DETAIL_VALUE_MAX_LENGTH) });
  }
  return details.length > 0 ? details : undefined;
}

/**
 * Normalize an alert into the flat, label-resolved payload the ui:// alert
 * card renders from. Reads the live API's field names first, then the SDK's.
 * The alert type is resolved from the context `@class` via the SDK's
 * ALERT_CONTEXT_TYPES mapping when no explicit type is present.
 */
export function buildAlertCard(alert: Partial<Alert> | null | undefined): AlertCard | null {
  if (!alert || typeof alert.alertUid !== "string" || alert.alertUid === "") {
    return null;
  }
  const live = alert as Partial<Alert> & LiveAlertFields;

  const contextClass = alert.alertContext?.["@class"];
  const contextLabel =
    typeof contextClass === "string" ? ALERT_CONTEXT_TYPES[contextClass] : undefined;

  const resolved =
    live.resolved === true ||
    alert.status === "resolved" ||
    (live.resolvedOn != null && live.resolvedOn !== "") ||
    alert.resolvedAt != null;

  const card: AlertCard = {
    alertUid: alert.alertUid,
    title: alert.alertType ?? contextLabel ?? alert.alertCategory ?? "Alert",
    canResolve: !resolved,
  };

  const message = nonEmpty(live.diagnostics) ?? nonEmpty(alert.message);
  if (message) card.message = message.slice(0, CARD_MESSAGE_MAX_LENGTH);
  if (typeof alert.priority === "string") card.priority = alert.priority;
  if (typeof live.resolved === "boolean") {
    card.status = live.resolved ? "Resolved" : "Open";
  } else if (typeof alert.status === "string" && alert.status) {
    card.status = alert.status.charAt(0).toUpperCase() + alert.status.slice(1);
  }
  const device = nonEmpty(live.alertSourceInfo?.deviceName) ?? nonEmpty(alert.hostname);
  if (device) card.device = device;
  const site = nonEmpty(live.alertSourceInfo?.siteName) ?? nonEmpty(alert.siteName);
  if (site) card.site = site;
  const category = nonEmpty(alert.alertCategory);
  if (category) card.category = category;
  const createdAt = toIso(live.timestamp) ?? toIso(alert.createdAt);
  if (createdAt) card.createdAt = createdAt;
  const resolvedBy = nonEmpty(alert.resolvedBy);
  if (resolvedBy) card.resolvedBy = resolvedBy;
  const ticket =
    typeof live.ticketNumber === "number" ? String(live.ticketNumber) : nonEmpty(live.ticketNumber);
  if (ticket) card.ticket = ticket;
  const details = sampleDetails(alert.alertContext);
  if (details) card.details = details;

  return card;
}


/** The device UID an alert relates to: live alertSourceInfo first, then the SDK field. */
export function alertDeviceUid(alert: unknown): string | undefined {
  const a = alert as {
    alertSourceInfo?: { deviceUid?: unknown } | null;
    deviceUid?: unknown;
  } | null;
  const uid = a?.alertSourceInfo?.deviceUid ?? a?.deviceUid;
  return typeof uid === "string" && uid !== "" ? uid : undefined;
}
