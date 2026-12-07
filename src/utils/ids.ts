/**
 * Validation for every identifier a tool argument can contribute to an
 * outbound request path.
 *
 * Why this exists: the Datto RMM client library places ids into URL paths
 * verbatim, so an id such as "../x" or "a?b" changes which endpoint is
 * called instead of failing. Tool arguments are model-controlled and the
 * model reads attacker-influenced text (alert messages, hostnames), so every
 * id is validated against a strict pattern BEFORE any SDK or fetch call.
 *
 * Do not swap UID_PATTERN for an RFC 4122 validator (zod `.uuid()` etc.):
 * real Datto device UIDs have non-standard version/variant nibbles and an
 * RFC validator rejects them.
 */

/** 8-4-4-4-12 hex, with no constraint on version or variant nibbles. */
export const UID_PATTERN =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** Account-level UIDs (short lowercase alphanumerics). No tool takes one today; exported for any that does. */
export const ACCOUNT_UID_PATTERN = /^[a-z0-9]+$/;

export type IdKind = "uid" | "mac" | "intList";

/** Every tool argument that is an id, keyed by tool name. */
export const ID_FIELDS: Record<string, Record<string, IdKind>> = {
  datto_list_devices: { siteUid: "uid" },
  datto_find_device: { siteUid: "uid" },
  datto_get_device: { deviceUid: "uid" },
  datto_list_alerts: { siteUid: "uid" },
  datto_get_alert: { alertUid: "uid" },
  datto_resolve_alert: { alertUid: "uid" },
  datto_get_site: { siteUid: "uid" },
  datto_run_quickjob: { deviceUid: "uid", componentUid: "uid" },
  datto_get_job: { jobUid: "uid" },
  datto_get_job_components: { jobUid: "uid" },
  datto_get_job_results: { jobUid: "uid", deviceUid: "uid" },
  datto_get_job_stdout: { jobUid: "uid", deviceUid: "uid" },
  datto_get_job_stderr: { jobUid: "uid", deviceUid: "uid" },
  datto_get_device_audit: { deviceUid: "uid" },
  datto_get_device_patches: { deviceUid: "uid" },
  datto_get_site_patches: { siteUid: "uid" },
  datto_list_activity_logs: { siteIds: "intList", userIds: "intList" },
  datto_find_device_by_mac: { macAddress: "mac" },
  datto_list_site_network_interfaces: { siteUid: "uid" },
  datto_get_esxi_host_audit: { deviceUid: "uid" },
};

/** True for a property name that looks like an id (used by the coverage test). */
export function isIdLikeField(property: string): boolean {
  return /(uid|ids?)$/i.test(property) || /^mac/i.test(property);
}

export function isUid(value: unknown): value is string {
  return typeof value === "string" && UID_PATTERN.test(value);
}

/** Positive safe integer. Strings are rejected: no tool schema accepts them. */
export function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** Strips `:` `-` `.` separators and requires exactly 12 hex digits; returns the bare hex or null. */
export function cleanMac(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const stripped = value.replace(/[:\-.]/g, "");
  return /^[0-9a-fA-F]{12}$/.test(stripped) ? stripped : null;
}

function valid(kind: IdKind, value: unknown): boolean {
  switch (kind) {
    case "uid":
      return isUid(value);
    case "mac":
      return cleanMac(value) !== null;
    case "intList":
      return Array.isArray(value) && value.every(isPositiveInt);
  }
}

/**
 * Returns an error message for the first invalid id argument, or null.
 * Present-but-undefined values are treated as absent; the message never
 * echoes the offending value.
 */
export function validateToolIds(
  tool: string,
  args: Record<string, unknown> | undefined
): string | null {
  const fields = ID_FIELDS[tool];
  if (!fields || !args) return null;
  for (const [field, kind] of Object.entries(fields)) {
    const value = args[field];
    if (value === undefined) continue;
    if (!valid(kind, value)) {
      return `Error: invalid ${field}. Nothing was queried.`;
    }
  }
  return null;
}

/** Throws a non-echoing error; for ids that arrive outside tool arguments (elicited input, API responses). */
export function assertUid(field: string, value: unknown): string {
  if (!isUid(value)) throw new Error(`invalid ${field}`);
  return value;
}

const SECRET_KEYS = ["apiSecretKey"];

/**
 * Defence in depth: replaces `apiSecretKey` (and `apiKey` when it sits in the
 * same object as an `apiSecretKey`) with "[REDACTED]" at any depth.
 */
export function redactSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const hasSecret = SECRET_KEYS.some((k) => k in obj);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (SECRET_KEYS.includes(k) || (hasSecret && k === "apiKey")) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = redactSecrets(v);
      }
    }
    return out;
  }
  return value;
}

/** Redacts within a tool-result text block: JSON structurally, anything else by pattern. */
export function redactSecretsInText(text: string): string {
  if (!text.includes("apiSecretKey")) return text;
  try {
    return JSON.stringify(redactSecrets(JSON.parse(text)), null, 2);
  } catch {
    const stringValue = /("(?:apiSecretKey|apiKey)"\s*:\s*)"(?:[^"\\]|\\.)*"/g;
    return text.replace(stringValue, '$1"[REDACTED]"');
  }
}
