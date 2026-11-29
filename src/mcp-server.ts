/**
 * Shared MCP server factory for Datto RMM.
 *
 * This module is **side-effect free** (importing it never starts a transport),
 * so it can be reused by every entrypoint:
 * - `index.ts` — stdio + Node HTTP transport
 * - `worker.ts` — Cloudflare Workers (Web Standard) transport
 *
 * All tools are exposed upfront for universal MCP client compatibility. A fresh
 * server is created per request (for credential isolation in HTTP/Workers mode).
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import {
  DattoRmmClient,
  type Component,
  type Device,
  type Platform,
  type QuickJobRequest,
} from "@wyre-ai/node-datto-rmm";
import { elicitSelection } from "./utils/elicitation.js";
import {
  ALERT_CARD_META,
  ALERT_CARD_RESOURCE_URI,
  MCP_APP_RESOURCE_MIME,
  applyBrandInjection,
  brandFromEnv,
  buildAlertCard,
} from "./alert-card.js";
import { ALERT_CARD_HTML } from "./generated/alert-card-html.js";
import { getDevicePatches, getSitePatches, type InstallStatus } from "./patches.js";
import { listDevices, type ListDevicesInput } from "./list-devices.js";

/**
 * Returns an error message naming any argument the tool does not declare in
 * its inputSchema, or null when every argument is known (or the tool itself
 * is unknown; the switch below reports that).
 */
export function findUnknownArguments(
  tools: Array<{ name: string; inputSchema: { properties?: Record<string, unknown> } }>,
  name: string,
  args: Record<string, unknown> | undefined
): string | null {
  const tool = tools.find((t) => t.name === name);
  if (!tool || !args) return null;
  const allowed = Object.keys(tool.inputSchema.properties ?? {});
  const unknown = Object.keys(args).filter((k) => !allowed.includes(k));
  if (unknown.length === 0) return null;
  return `Error: ${name} does not accept ${unknown.map((k) => `"${k}"`).join(", ")}. ` +
    `Accepted arguments: ${allowed.length ? allowed.join(", ") : "(none)"}. ` +
    `Nothing was queried, because an ignored filter would return unfiltered results that look filtered.`;
}
import { listActivityLogs } from "./activity-logs.js";
import { listUsers } from "./users.js";
import { findDevicesByMacAddress } from "./mac-lookup.js";
import { listSiteNetworkInterfaces } from "./network-interfaces.js";
import { getEsxiHostAudit } from "./esxi-audit.js";
import { parseDeviceUid, parseUdfFields } from "./udf.js";
import { listDeviceJobs } from "./device-jobs.js";
import {
  applyUntrustedContentMarkers,
  type ToolResultLike,
} from "./untrusted-content.js";

// ---------------------------------------------------------------------------
// Credentials
// ---------------------------------------------------------------------------

export interface DattoCredentials {
  apiKey: string;
  apiSecretKey: string;
  platform: Platform;
}

const VALID_PLATFORMS: Platform[] = [
  "pinotage",
  "merlot",
  "concord",
  "vidal",
  "zinfandel",
  "syrah",
];

/**
 * Resolve a platform string to a valid Platform, defaulting to "concord".
 */
export function resolvePlatform(platform: string | undefined): Platform {
  return platform && VALID_PLATFORMS.includes(platform as Platform)
    ? (platform as Platform)
    : "concord";
}

/**
 * Read credentials from environment variables (stdio / env HTTP mode).
 */
export function getCredentials(): DattoCredentials | null {
  const apiKey = process.env.DATTO_API_KEY || process.env.X_API_KEY;
  const apiSecretKey = process.env.DATTO_API_SECRET || process.env.X_API_SECRET;
  const platformEnv = process.env.DATTO_PLATFORM || "concord";

  if (!apiKey || !apiSecretKey) {
    return null;
  }

  return { apiKey, apiSecretKey, platform: resolvePlatform(platformEnv) };
}

/**
 * Resolve per-request gateway credentials from a header accessor.
 *
 * Works with any transport: pass a getter that returns a (lowercased) header
 * value. Returns `{ creds }` when the required headers are present, or
 * `{ error }` otherwise.
 *
 * Gateway header mapping:
 *   X-Datto-API-Key    -> apiKey
 *   X-Datto-API-Secret -> apiSecretKey
 *   X-Datto-Platform   -> platform (optional, defaults to concord)
 */
export function resolveGatewayCredentials(
  getHeader: (lowerName: string) => string | undefined
): { creds?: DattoCredentials; error?: string } {
  const apiKey = getHeader("x-datto-api-key");
  const apiSecret = getHeader("x-datto-api-secret");
  const platform = getHeader("x-datto-platform");

  if (!apiKey || !apiSecret) {
    return {
      error:
        "Gateway mode requires X-Datto-API-Key and X-Datto-API-Secret headers",
    };
  }

  return {
    creds: {
      apiKey,
      apiSecretKey: apiSecret,
      platform: resolvePlatform(platform),
    },
  };
}

function createClient(creds: DattoCredentials): DattoRmmClient {
  return new DattoRmmClient({
    apiKey: creds.apiKey,
    apiSecretKey: creds.apiSecretKey,
    platform: creds.platform,
  });
}

// ---------------------------------------------------------------------------
// Helper to collect items from async iterator
// ---------------------------------------------------------------------------

async function collectItems<T>(
  iterable: AsyncIterable<T>,
  max: number
): Promise<T[]> {
  const items: T[] = [];
  for await (const item of iterable) {
    items.push(item);
    if (items.length >= max) break;
  }
  return items;
}

// ---------------------------------------------------------------------------
// Hostname lookup helper
// ---------------------------------------------------------------------------

/**
 * Query params for device list endpoints. The Datto RMM API supports
 * server-side hostname filtering (substring match) on both
 * `GET /v2/account/devices` and `GET /v2/site/{siteUid}/devices`. The SDK's
 * typed params only cover pagination, but it forwards extra query params
 * verbatim, so we pass `hostname` through and refine the (already narrowed)
 * result client-side for exact matching.
 */
interface DeviceSearchQuery {
  hostname?: string;
  page?: number;
  max?: number;
}

/**
 * The SDK returns raw Datto RMM API payloads; these runtime field names are
 * not part of the SDK's typed `Device` interface yet.
 */
type RawDevice = Device & {
  online?: boolean;
  lastSeen?: number | string;
  intIpAddress?: string;
  extIpAddress?: string;
  portalUrl?: string;
};

/** Lightweight device summary returned by datto_find_device and datto_find_device_by_mac. */
export interface DeviceMatch {
  uid: string;
  hostname: string;
  siteUid?: string;
  siteName?: string;
  online?: boolean;
  intIpAddress?: string;
  extIpAddress?: string;
  operatingSystem?: string;
  lastSeen?: number | string;
  portalUrl?: string;
}

/**
 * Strips null/empty-string UDF (user-defined field) entries from a device
 * record before it's serialised to the caller.
 *
 * Live sweep (4 Oct 2026) found every device record carries a `udf` object
 * with 300 keys (`udf1`-`udf300`), almost all null — about 2,500 tokens of
 * pure noise per device, meaning `datto_list_devices` with its default
 * max: 50 was returning roughly 125k tokens of nulls alone. Only non-null,
 * non-empty-string UDF values (e.g. a real `udf19` note an RMM policy
 * wrote) carry any information, so this keeps only those. A device with no
 * `udf` object at all, or a non-object `udf`, passes through unchanged.
 */
export function compactUdf(
  device: Record<string, unknown>
): Record<string, unknown> {
  const udf = device?.udf;
  if (typeof udf !== "object" || udf === null) {
    return device;
  }

  const compact: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(udf as Record<string, unknown>)) {
    if (value === null || value === "") continue;
    compact[key] = value;
  }

  return { ...device, udf: compact };
}

/** Shared mapping from a raw SDK `Device` to the lightweight summary both datto_find_device and datto_find_device_by_mac return. */
function toDeviceMatch(device: Device): DeviceMatch {
  const raw = device as RawDevice;
  return {
    uid: device.uid,
    hostname: device.hostname,
    siteUid: device.siteUid,
    siteName: device.siteName,
    online: raw.online ?? raw.isOnline,
    intIpAddress: raw.intIpAddress,
    extIpAddress: raw.extIpAddress,
    operatingSystem: device.operatingSystem,
    lastSeen: raw.lastSeen ?? raw.lastSeenAt,
    portalUrl: raw.portalUrl,
  };
}

export async function findDevicesByHostname(
  client: DattoRmmClient,
  hostname: string,
  options: { siteUid?: string; exactMatch?: boolean; max?: number } = {}
): Promise<DeviceMatch[]> {
  const needle = hostname.trim().toLowerCase();
  const { siteUid, exactMatch = true, max = 25 } = options;

  // One server-filtered page (API page cap: 250) is plenty for a hostname
  // lookup; the API's hostname filter does the heavy lifting server-side.
  const query: DeviceSearchQuery = { hostname: needle, max: 250 };
  const response = siteUid
    ? await client.sites.devices(siteUid, query)
    : await client.account.devices(query);

  return (response.devices ?? [])
    .filter((device) => {
      const candidate = device.hostname?.trim().toLowerCase();
      if (!candidate) return false;
      return exactMatch ? candidate === needle : candidate.includes(needle);
    })
    .slice(0, Math.max(1, max))
    .map(toDeviceMatch);
}

// ---------------------------------------------------------------------------
// Component catalogue
// ---------------------------------------------------------------------------

/**
 * The published `@wyre-ai/node-datto-rmm@1.1.0` `Component` type is a
 * good-faith guess at the `GET /v2/account/components` response shape, not
 * a verified spec. Confirmed live against a real account (2026-09-26,
 * `GET /account/components?max=250`, 250+ components inspected): every
 * component has exactly `id`, `credentialsRequired`, `uid`, `name`,
 * `description`, `categoryCode`, `variables` — there is no `level` or
 * `category` field at all. Datto does not expose a component's security
 * Level over this endpoint (see the tool description for what that means
 * for diagnosing datto_run_quickjob failures). `category` is kept as a
 * defensive fallback in case a differently-configured account or API
 * version ever sends it instead (see `RawDevice` above for the same
 * pattern), but `categoryCode` is what the live API actually returns.
 *
 * The SDK doesn't declare `variables` on `Component` at all, and its shape
 * isn't documented anywhere in the SDK's types, so each entry is read
 * defensively field-by-field in toComponentVariableSummary below.
 */
type RawComponent = Component & {
  categoryCode?: string;
  credentialsRequired?: boolean;
  variables?: unknown[];
};

/**
 * Compact summary of one of a component's expected input variables — what
 * datto_run_quickjob's `variables` map needs to be filled in with to run
 * this component. The SDK doesn't type this shape, so every field is read
 * defensively and only included when present.
 */
export interface ComponentVariableSummary {
  name?: string;
  type?: string;
  defaultValue?: string;
  description?: string;
}

function toComponentVariableSummary(raw: unknown): ComponentVariableSummary {
  const v = (raw ?? {}) as Record<string, unknown>;
  const summary: ComponentVariableSummary = {};
  if (typeof v.name === "string") summary.name = v.name;
  if (typeof v.type === "string") summary.type = v.type;
  const defaultValue = v.defaultValue ?? v.default ?? v.value;
  if (typeof defaultValue === "string") summary.defaultValue = defaultValue;
  if (typeof v.description === "string") summary.description = v.description;
  return summary;
}

/** Component summary returned by datto_list_components. */
export interface ComponentMatch {
  uid: string;
  name: string;
  description?: string;
  categoryCode?: string;
  credentialsRequired?: boolean;
  variables?: ComponentVariableSummary[];
}

function toComponentMatch(component: Component): ComponentMatch {
  const raw = component as RawComponent;
  return {
    uid: component.uid,
    name: component.name,
    description: component.description,
    categoryCode: raw.categoryCode ?? raw.category,
    credentialsRequired: raw.credentialsRequired,
    variables: Array.isArray(raw.variables)
      ? raw.variables.map(toComponentVariableSummary)
      : undefined,
  };
}

// ---------------------------------------------------------------------------
// Quick job payload shape
// ---------------------------------------------------------------------------

/**
 * The correct `POST/PUT .../device/{uid}/quickjob` request body, verified
 * empirically against the live Datto RMM API (2026-09-14). The API rejects
 * the flat shape the published `@wyre-ai/node-datto-rmm@1.1.0` types declare
 * (`{ jobName, componentUid, variables }`) with HTTP 400
 * `{"errorMessage":"Failed to read request"}` — it never parses and no job
 * is created. It requires `componentUid` and `variables` nested under
 * `jobComponent`, with `variables` as an ARRAY of `{name, value}` pairs
 * rather than a key/value map:
 *
 *   { jobName, jobComponent: { componentUid, variables: [{name, value}] } }
 *
 * The SDK's `createQuickJob` forwards the request body verbatim, so this
 * nested shape works at runtime today even though the library's exported
 * `QuickJobRequest` type is still the wrong flat one. A fix to the library
 * itself is pending upstream but not yet published. Once
 * `@wyre-ai/node-datto-rmm` publishes the corrected type, remove this local
 * interface and the `as unknown as QuickJobRequest` cast at the call site
 * below — do NOT "simplify" the payload back to the flat shape, it will
 * start failing against the real API again.
 */
interface QuickJobRequestBody {
  jobName: string;
  jobComponent: {
    componentUid: string;
    variables: { name: string; value: string }[];
  };
}

// ---------------------------------------------------------------------------
// Server factory — creates a fresh server per request (stateless HTTP mode)
// ---------------------------------------------------------------------------

/**
 * The returned server is NOT registered as "the" server anywhere here —
 * callers are responsible for binding it into the per-request `server-ref`
 * AsyncLocalStorage context (via `runWithServerRef` / `bindServerRef`) so
 * elicitation helpers (`utils/elicitation.ts`) resolve the right server
 * even after await gaps. See `utils/server-ref.ts` for why this matters.
 */
/**
 * Who is calling, when the server is fronted by a gateway that authenticates
 * end users itself.
 *
 * The Datto RMM API has no impersonation: every job records the API account
 * that created it, never the person who asked for it. On a shared service
 * account that makes the job history useless for answering "who ran this?" —
 * every entry names the integration. Carrying the caller's identity into the
 * job NAME is the only attribution the API allows.
 *
 * ADVISORY, not enforced. It affects labelling only, never authorization, and
 * a deployment without a gateway simply leaves it unset.
 */
export interface RequestContext {
  /** UPN/email of the end user, from the gateway. */
  callerUpn?: string;
}

/** Longest UPN carried into a job name. Real ones are far shorter; this only
 *  stops a malformed value from dominating the console's activity list. */
const MAX_CALLER_UPN_LENGTH = 64;

/**
 * Makes a gateway-supplied UPN safe to embed in a job name.
 *
 * Square brackets are removed, and that is the part that matters. The
 * attribution suffix is bracket-delimited, so a UPN containing `]` could
 * close it early and open a second one - `x] [admin@corp` would render as
 * `Job [x] [admin@corp]` and read as though the admin had run the job. It
 * would also defeat the idempotency check below. Real UPNs never contain
 * brackets, so removing them costs nothing.
 *
 * Control characters go too (they corrupt the console's rendering and this
 * log line), and the result is capped.
 *
 * @param raw - UPN as received from the gateway, if any.
 * @returns A UPN safe to embed, or undefined if nothing usable remains.
 */
function sanitizeCallerUpn(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/[\x00-\x1f\x7f[\\\]]/g, "").trim();
  if (!cleaned) return undefined;
  return cleaned.slice(0, MAX_CALLER_UPN_LENGTH);
}

/**
 * Appends ` [upn]` so a job in the Datto console names the human behind it.
 *
 * The suffix is always the gateway's own attribution and always last. A
 * caller-supplied name that already ends in some other bracketed text keeps
 * it and gains the attribution after it (`Job [ticket-12] [someone@corp]`) -
 * that text is part of the name the caller chose, not a competing claim about
 * who ran the job.
 *
 * @param jobName - Name as supplied by the caller.
 * @param callerUpn - Sanitized caller identity, if the gateway supplied one.
 * @returns The job name, attributed when a caller is known.
 */
function attributeJobName(jobName: string, callerUpn?: string): string {
  const upn = sanitizeCallerUpn(callerUpn);
  if (!upn) return jobName;
  // Idempotent: a retry, or a caller that already attributed the name, must
  // not accumulate duplicate suffixes.
  if (jobName.endsWith(`[${upn}]`)) return jobName;
  return `${jobName} [${upn}]`;
}

/**
 * Creates an MCP server instance for a single request.
 *
 * @param credentialOverrides - Datto credentials for this request. Supplied
 * per request in gateway mode; falls back to the process environment
 * otherwise.
 * @param requestContext - Caller identity from the gateway, used to attribute
 * created quick jobs. Labelling only - never authorization.
 * @returns A configured server, to be connected to a transport and closed
 * when the request completes.
 */
export function createMcpServer(
  credentialOverrides?: DattoCredentials,
  requestContext?: RequestContext
): Server {
  const server = new Server(
    {
      name: "datto-rmm-mcp",
      version: "1.0.0",
    },
    {
      capabilities: {
        tools: {},
        resources: {},
        extensions: {
          "io.modelcontextprotocol/ui": {},
        },
      },
    }
  );

  const toolDefinitions: Tool[] = [
        {
          name: "datto_list_devices",
          description:
            "List devices in Datto RMM, optionally filtered. Returns { totalCount, returned, truncated, devices }: totalCount is how many devices match every filter, so returned < totalCount means the list was capped by max. Text filters are case-insensitive partial matches. To resolve one hostname to a UID, datto_find_device is lighter.",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              siteUid: {
                type: "string",
                description: "Only devices in this site (optional)",
              },
              hostname: {
                type: "string",
                description: "Partial hostname match",
              },
              deviceType: {
                type: "string",
                description: "Partial match on device type category, e.g. Server, Desktop, Laptop, 'ESXi Host', 'Network Device'",
              },
              operatingSystem: {
                type: "string",
                description: "Partial operating system match, e.g. '2019' or 'Windows 11'",
              },
              siteName: {
                type: "string",
                description: "Partial site name match",
              },
              deviceClass: {
                type: "string",
                enum: ["device", "esxihost"],
                description: "Exact device class. 'esxihost' for VMware ESXi hosts, 'device' for everything else",
              },
              max: {
                type: "number",
                description: "Maximum devices to return (default 50, up to 5000)",
                default: 50,
              },
            },
            additionalProperties: false,
          },
        },
        {
          name: "datto_find_device",
          description:
            "Find a device by hostname and return its UID plus a lightweight summary. Use this before datto_get_device when the user provides a hostname instead of a UID.",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              hostname: {
                type: "string",
                description: "Hostname to search for, for example APP-HV-HOST06",
              },
              siteUid: {
                type: "string",
                description:
                  "Optional site UID to narrow the hostname lookup to one site",
              },
              exactMatch: {
                type: "boolean",
                description:
                  "Require an exact (case-insensitive) hostname match. Set to false for partial/substring matching. Defaults to true.",
                default: true,
              },
              max: {
                type: "number",
                description:
                  "Maximum number of matching devices to return (default: 25)",
                default: 25,
              },
            },
            required: ["hostname"],
          },
        },
        {
          name: "datto_get_device",
          description:
            "Get full details for a specific device by its UID. If you only have a hostname, call datto_find_device first to resolve the UID.",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              deviceUid: {
                type: "string",
                description: "The device UID",
              },
            },
            required: ["deviceUid"],
          },
        },
        {
          name: "datto_list_alerts",
          description: "List open alerts. Can filter by site.",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              siteUid: {
                type: "string",
                description:
                  "Filter alerts by site UID (optional - if omitted, returns all account alerts)",
              },
              max: {
                type: "number",
                description: "Maximum number of results (default: 50)",
                default: 50,
              },
            },
          },
        },
        {
          name: "datto_get_alert",
          description: "Get details for a specific alert by its UID",
          annotations: { readOnlyHint: true },
          _meta: ALERT_CARD_META,
          inputSchema: {
            type: "object",
            properties: {
              alertUid: {
                type: "string",
                description: "The alert UID",
              },
            },
            required: ["alertUid"],
          },
        },
        {
          name: "datto_resolve_alert",
          description: "Resolve an alert by its UID",
          _meta: ALERT_CARD_META,
          inputSchema: {
            type: "object",
            properties: {
              alertUid: {
                type: "string",
                description: "The alert UID to resolve",
              },
            },
            required: ["alertUid"],
          },
        },
        {
          name: "datto_list_sites",
          description: "List all sites in the account",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              max: {
                type: "number",
                description: "Maximum number of results (default: 50)",
                default: 50,
              },
            },
          },
        },
        {
          name: "datto_get_site",
          description: "Get details for a specific site by its UID",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              siteUid: {
                type: "string",
                description: "The site UID",
              },
            },
            required: ["siteUid"],
          },
        },
        {
          name: "datto_list_components",
          description:
            "List components (the scripts/monitors available to run as quick jobs) in the account, optionally filtered by a case-insensitive substring of the name. Use this to find a componentUid for datto_run_quickjob — otherwise there's no way to get one short of the Datto RMM web UI. Each result's `variables` lists what datto_run_quickjob's `variables` map needs to be filled in with to run that component. A quickjob HTTP 500 usually means the API user's security role is below the component's Level (Datto returns 500 where 403 belongs). The API does not expose component Level; check it in the RMM web UI under the component's settings before blaming the payload.",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              name: {
                type: "string",
                description:
                  'Case-insensitive substring filter on component name, e.g. "disk" or "cleanup". Applied across every page of the account\'s component catalogue before truncating to max, so a match on a later page isn\'t missed.',
              },
              max: {
                type: "number",
                description: "Maximum number of results (default: 50)",
                default: 50,
              },
            },
          },
        },
        {
          name: "datto_run_quickjob",
          description:
            "Run a quick job on a device. Returns a job UID — pass it to datto_get_job, datto_get_job_components, datto_get_job_results, datto_get_job_stdout, and datto_get_job_stderr to check the job's status and retrieve its output, since this call itself is fire-and-forget.",
          inputSchema: {
            type: "object",
            properties: {
              deviceUid: {
                type: "string",
                description: "The device UID to run the job on",
              },
              jobName: {
                type: "string",
                description: "Name for the quick job",
              },
              componentUid: {
                type: "string",
                description: "UID of the component to run",
              },
              variables: {
                type: "object",
                description: "Variables to pass to the job (key-value pairs)",
                additionalProperties: { type: "string" },
              },
            },
            required: ["deviceUid", "jobName", "componentUid"],
          },
        },
        {
          name: "datto_get_job",
          description:
            "Get status and details for a quick job by its UID (e.g. queued/running/completed, device count, timestamps). Use this after datto_run_quickjob to check whether the job finished and how it went.",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              jobUid: {
                type: "string",
                description: "The job UID, returned by datto_run_quickjob",
              },
            },
            required: ["jobUid"],
          },
        },
        {
          name: "datto_get_job_components",
          description:
            "Get the components (scripts/actions and their variables) that make up a quick job",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              jobUid: {
                type: "string",
                description: "The job UID",
              },
            },
            required: ["jobUid"],
          },
        },
        {
          name: "datto_get_job_results",
          description:
            "Get the result of a quick job on one specific device — status, exit code, timing, and error message if it failed. Use datto_get_job first if you need to find which devices the job ran on.",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              jobUid: {
                type: "string",
                description: "The job UID",
              },
              deviceUid: {
                type: "string",
                description: "The device UID to get the job result for",
              },
            },
            required: ["jobUid", "deviceUid"],
          },
        },
        {
          name: "datto_get_job_stdout",
          description:
            "Get the captured stdout output of a quick job on a specific device. Use this to diagnose what a script actually printed when a quick job's outcome is unclear.",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              jobUid: {
                type: "string",
                description: "The job UID",
              },
              deviceUid: {
                type: "string",
                description: "The device UID",
              },
            },
            required: ["jobUid", "deviceUid"],
          },
        },
        {
          name: "datto_get_job_stderr",
          description:
            "Get the captured stderr output of a quick job on a specific device. Use this to diagnose why a quick job failed.",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              jobUid: {
                type: "string",
                description: "The job UID",
              },
              deviceUid: {
                type: "string",
                description: "The device UID",
              },
            },
            required: ["jobUid", "deviceUid"],
          },
        },
        {
          name: "datto_list_device_jobs",
          description:
            "List the jobs (quick jobs and scheduled jobs) that ran on a device, newest first, from the Datto RMM activity log. Use this to find a jobUid when you don't already have one, e.g. \"the last Get-NitroPDFInfo run on device X\" - then pass the jobUid and deviceUid to datto_get_job_results, datto_get_job_stdout or datto_get_job_stderr. Defaults to the last 7 days. Each row has the jobUid, job name, component name(s), deployment time and, for the job's most recent run, its status and run time. Datto RMM keeps results and output only for a job's LATEST run on a device, so for a recurring job the older rows carry no status and the output tools return the latest run. The API exposes no job end time. Requires the API user to have the Audit: View permission. If you only have a hostname, call datto_find_device first.",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              deviceUid: {
                type: "string",
                description: "The device UID",
              },
              since: {
                type: "string",
                description:
                  "Start of the window, ISO 8601 date or date-time (UTC if no offset), e.g. 2026-11-01. Defaults to 7 days before until.",
              },
              until: {
                type: "string",
                description:
                  "End of the window, ISO 8601 date or date-time. Defaults to now.",
              },
              name: {
                type: "string",
                description:
                  'Case-insensitive substring filter on the job name or its component name(s), e.g. "NitroPDF".',
              },
              max: {
                type: "number",
                description: "Maximum number of job runs to return (default: 25, max: 100)",
                default: 25,
              },
            },
            required: ["deviceUid"],
          },
        },
        {
          name: "datto_get_device_audit",
          description:
            "Get audit data for a device (hardware, software, OS information)",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              deviceUid: {
                type: "string",
                description: "The device UID",
              },
              auditType: {
                type: "string",
                enum: ["full", "software"],
                description:
                  "Type of audit: 'full' for complete audit or 'software' for software inventory only",
                default: "full",
              },
            },
            required: ["deviceUid"],
          },
        },
        {
          name: "datto_get_device_patches",
          description:
            "Get Windows patch status for ONE device - one row per patch with its install status on that device (INSTALLED / APPROVED_PENDING / NOT_APPROVED), severity, reboot requirement and KB article. Use this to answer 'what is missing on <device>'. Follows every page; totalCount and truncated say whether the list is complete.",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              deviceUid: {
                type: "string",
                description: "The device UID",
              },
              installStatus: {
                type: "string",
                enum: ["INSTALLED", "APPROVED_PENDING", "NOT_APPROVED"],
                description: "Optional filter on install status",
              },
              max: {
                type: "number",
                description: "Maximum rows to return across all pages (default 2000)",
              },
            },
            required: ["deviceUid"],
          },
        },
        {
          name: "datto_get_site_patches",
          description:
            "Site-wide Windows patch summary - one row PER PATCH (not per device) with its severity, install status and totalDevices, the number of devices in the site it applies to. It does not say which devices; for 'what is missing on <device>' use datto_get_device_patches. Follows every page; totalCount and truncated say whether the list is complete. Patch descriptions are omitted unless includeDescriptions is true.",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              siteUid: {
                type: "string",
                description: "The site UID",
              },
              installStatus: {
                type: "string",
                enum: ["INSTALLED", "APPROVED_PENDING", "NOT_APPROVED"],
                description: "Optional filter on install status",
              },
              max: {
                type: "number",
                description: "Maximum rows to return across all pages (default 2000)",
              },
              includeDescriptions: {
                type: "boolean",
                description: "Include Microsoft's long patch descriptions (default false; they are boilerplate and large)",
              },
            },
            required: ["siteUid"],
          },
        },
        {
          name: "datto_list_activity_logs",
          description:
            "RMM activity log: who remotely took over or screen-controlled a device and when, web remote PowerShell sessions, file transfers, jobs created/deployed, console logins, and patch runs. For anything older than 24 hours, pass `from` explicitly - by default this only looks back 24 hours. Useful entity/category/action filters for \"who was on that machine\": DEVICE/remote/jrto (remote takeover - details include remote_session.type, start/end dates, user, source IP, device.hostname), USER/web.remote/rto (Web Remote), USER/account/login (console logins). Also covers DEVICE/job/deployment, USER/job/create, DEVICE/patch/audit, DEVICE/patch/run. Pass `cursor` (from a prior call's `nextCursor`) to page forward.",
          inputSchema: {
            type: "object",
            properties: {
              from: {
                type: "string",
                description:
                  "Start of the time range (any format Date can parse). Default: 24 hours ago. Required for anything older than that.",
              },
              until: {
                type: "string",
                description: "End of the time range (any format Date can parse).",
              },
              entities: {
                type: "array",
                items: { type: "string", enum: ["device", "user"] },
                description: "Filter by entity type.",
              },
              categories: {
                type: "array",
                items: { type: "string" },
                description: 'Filter by category, e.g. "remote", "job", "account", "patch".',
              },
              actions: {
                type: "array",
                items: { type: "string" },
                description: 'Filter by action, e.g. "jrto", "rto", "login", "deployment".',
              },
              siteIds: {
                type: "array",
                items: { type: "number" },
                description: "Filter by site ID.",
              },
              userIds: {
                type: "array",
                items: { type: "number" },
                description: "Filter by user ID.",
              },
              searchQuery: {
                type: "string",
                description:
                  'Lucene-style query, e.g. \'data.filter_id : "filterId" AND device.hostname : "hostname"\'.',
              },
              order: {
                type: "string",
                enum: ["asc", "desc"],
                description: "Sort order by creation date. Default: desc.",
                default: "desc",
              },
              size: {
                type: "number",
                description: "Page size, clamped to 1-250. Default: 50.",
                default: 50,
              },
              cursor: {
                type: "string",
                description: "Opaque pagination cursor from a prior response's nextCursor.",
              },
            },
          },
        },
        {
          name: "datto_list_users",
          description:
            "RMM console user accounts: who can log in to Datto RMM and remotely access managed devices, with last access and disabled state.",
          inputSchema: {
            type: "object",
            properties: {},
          },
        },
        {
          name: "datto_find_device_by_mac",
          description:
            "Find device(s) by MAC address. Accepts common formats (aa:bb:cc:dd:ee:ff, aa-bb-cc-dd-ee-ff, aabb.ccdd.eeff, or bare hex) and normalises automatically. Returns a lightweight summary per match, same shape as datto_find_device.",
          inputSchema: {
            type: "object",
            properties: {
              macAddress: {
                type: "string",
                description: "MAC address in any common format",
              },
            },
            required: ["macAddress"],
          },
        },
        {
          name: "datto_list_site_network_interfaces",
          description:
            "IP and MAC addresses for every device in a site - answers 'what is at 10.x.x.x at this client'.",
          inputSchema: {
            type: "object",
            properties: {
              siteUid: {
                type: "string",
                description: "The site UID",
              },
              max: {
                type: "number",
                description: "Maximum number of devices to return (default: 250)",
                default: 250,
              },
            },
            required: ["siteUid"],
          },
        },
        {
          name: "datto_get_esxi_host_audit",
          description:
            "Get audit data for a VMware ESXi host (system info, guests, processors, NICs, memory, datastores). Only works for devices that are VMware ESXi hosts - any other device returns an error.",
          inputSchema: {
            type: "object",
            properties: {
              deviceUid: {
                type: "string",
                description: "The device UID",
              },
            },
            required: ["deviceUid"],
          },
        },
        {
          name: "datto_set_device_udf",
          description:
            "Sets user-defined fields (UDF1-UDF300) on a device. Only the fields you send change; omitted UDFs keep their current values. An empty string deletes a field.",
          inputSchema: {
            type: "object",
            properties: {
              deviceUid: {
                type: "string",
                description: "The device UID",
              },
              udf: {
                type: "object",
                description:
                  'UDF values keyed udf1 through udf300, e.g. { "udf3": "Finance" }',
                additionalProperties: { type: "string" },
              },
            },
            required: ["deviceUid", "udf"],
          },
        },
      ];

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return { tools: toolDefinitions };
  });

  // MCP Apps (SEP-1865): the ui:// alert card is static HTML embedded at
  // build time (src/generated/alert-card-html.ts), so it serves identically
  // from stdio, Node HTTP, and the fs-less Cloudflare Workers runtime.
  server.setRequestHandler(ListResourcesRequestSchema, async () => {
    return {
      resources: [
        {
          uri: ALERT_CARD_RESOURCE_URI,
          name: "Datto RMM Alert Card",
          description: "Interactive MCP Apps card rendering a Datto RMM alert",
          mimeType: MCP_APP_RESOURCE_MIME,
        },
      ],
    };
  });

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const { uri } = request.params;
    if (uri !== ALERT_CARD_RESOURCE_URI) {
      throw new Error(`Unknown resource: ${uri}`);
    }
    return {
      contents: [
        {
          uri,
          mimeType: MCP_APP_RESOURCE_MIME,
          // The card ships neutral; operators brand it at serve time via
          // MCP_BRAND_* env vars (no vars = HTML served unchanged).
          text: applyBrandInjection(ALERT_CARD_HTML, brandFromEnv()),
        },
      ],
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;

    // Reject arguments a tool does not declare. MCP clients pass plausible
    // extra filters (e.g. deviceType on datto_list_devices before it had
    // one); silently dropping them returned unfiltered data that looked like
    // a filtered answer. An explicit error lets the caller correct itself.
    const unknownArgs = findUnknownArguments(toolDefinitions, name, args);
    if (unknownArgs) {
      return {
        content: [{ type: "text", text: unknownArgs }],
        isError: true,
      };
    }
    const creds = credentialOverrides ?? getCredentials();

    if (!creds) {
      return {
        content: [
          {
            type: "text",
            text: "Error: No API credentials provided. Please configure your Datto RMM API key and secret via DATTO_API_KEY and DATTO_API_SECRET environment variables.",
          },
        ],
        isError: true,
      };
    }

    const client = createClient(creds);

    // Every branch below returns raw tool output; wrapping happens once,
    // after this IIFE settles, via applyUntrustedContentMarkers — see
    // untrusted-content.ts for why and for which tools.
    const result = await (async (): Promise<ToolResultLike> => {
      try {
      switch (name) {
        case "datto_list_devices": {
          const params = args as ListDevicesInput;
          let siteUid = params.siteUid;
          const hasFilter = Boolean(
            params.hostname || params.deviceType || params.operatingSystem || params.siteName || params.deviceClass
          );

          // If no filter at all, ask the user if they want to narrow by site
          if (!siteUid && !hasFilter) {
            const siteFilter = await elicitSelection(
              "Listing all devices across all sites can return a large result set. Would you like to filter by a specific site?",
              "site",
              [
                { value: "__all__", label: "All sites (no filter)" },
                { value: "__enter__", label: "Enter a site UID manually" },
              ]
            );
            if (siteFilter === "__enter__") {
              const { elicitText } = await import("./utils/elicitation.js");
              const enteredUid = await elicitText(
                "Enter the site UID to filter devices by.",
                "siteUid",
                "The site UID from Datto RMM"
              );
              if (enteredUid) {
                siteUid = enteredUid;
              }
            }
          }

          const listed = await listDevices(creds, { ...params, siteUid }, (d) => compactUdf(d));

          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(listed, null, 2),
              },
            ],
          };
        }

        case "datto_find_device": {
          const {
            hostname,
            siteUid,
            exactMatch = true,
            max = 25,
          } = args as {
            hostname: string;
            siteUid?: string;
            exactMatch?: boolean;
            max?: number;
          };

          if (!hostname?.trim()) {
            return {
              content: [
                { type: "text", text: "Error: hostname must not be empty" },
              ],
              isError: true,
            };
          }

          const devices = await findDevicesByHostname(client, hostname, {
            siteUid,
            exactMatch,
            max,
          });

          // Explicit not-found error instead of an empty success — empty
          // successes invite downstream LLM hallucination.
          if (devices.length === 0) {
            const scope = siteUid ? ` in site ${siteUid}` : "";
            const hint = exactMatch
              ? " Retry with exactMatch: false for partial matching, or verify the hostname with datto_list_devices."
              : " Verify the hostname with datto_list_devices.";
            return {
              content: [
                {
                  type: "text",
                  text: `No devices found matching hostname "${hostname}"${scope}.${hint}`,
                },
              ],
              isError: true,
            };
          }

          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  { count: devices.length, devices },
                  null,
                  2
                ),
              },
            ],
          };
        }

        case "datto_get_device": {
          const { deviceUid } = args as { deviceUid: string };
          const device = await client.devices.get(deviceUid);
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  device
                    ? compactUdf(device as unknown as Record<string, unknown>)
                    : {},
                  null,
                  2
                ),
              },
            ],
          };
        }

        case "datto_list_alerts": {
          const params = args as { siteUid?: string; max?: number };
          const max = params.max || 50;
          let siteUid = params.siteUid;

          // If no site filter, ask the user if they want to narrow by site
          if (!siteUid) {
            const siteFilter = await elicitSelection(
              "Listing all open alerts can return many results. Would you like to filter by a specific site?",
              "site",
              [
                { value: "__all__", label: "All sites (no filter)" },
                { value: "__enter__", label: "Enter a site UID manually" },
              ]
            );
            if (siteFilter === "__enter__") {
              const { elicitText } = await import("./utils/elicitation.js");
              const enteredUid = await elicitText(
                "Enter the site UID to filter alerts by.",
                "siteUid",
                "The site UID from Datto RMM"
              );
              if (enteredUid) {
                siteUid = enteredUid;
              }
            }
          }

          let alerts;
          if (siteUid) {
            alerts = await collectItems(client.sites.alertsOpenAll(siteUid), max);
          } else {
            alerts = await collectItems(client.account.alertsOpenAll(), max);
          }

          return {
            content: [
              { type: "text", text: JSON.stringify(alerts ?? [], null, 2) },
            ],
          };
        }

        case "datto_get_alert": {
          const { alertUid } = args as { alertUid: string };
          const alert = await client.alerts.get(alertUid);
          // MCP Apps: attach the normalized payload the ui:// alert card
          // renders from. Best-effort — a null card just means no UI surface.
          const card = buildAlertCard(alert);
          const structuredContent = card ? { ...alert, _card: card } : alert;
          const summary = card
            ? `Alert on ${card.device}: ${card.title} (${card.priority}, ${card.status})`
            : `Alert ${alertUid}: ${alert?.message ?? "no details available"}`;
          return {
            content: [{ type: "text", text: summary }],
            structuredContent: structuredContent ?? {},
          };
        }

        case "datto_resolve_alert": {
          const { alertUid } = args as { alertUid: string };
          const result = await client.alerts.resolve(alertUid);
          return {
            content: [
              { type: "text", text: JSON.stringify(result ?? {}, null, 2) },
            ],
          };
        }

        case "datto_list_sites": {
          const params = args as { max?: number };
          const max = params.max || 50;
          const sites = await collectItems(client.account.sitesAll(), max);
          return {
            content: [
              { type: "text", text: JSON.stringify(sites ?? [], null, 2) },
            ],
          };
        }

        case "datto_get_site": {
          const { siteUid } = args as { siteUid: string };
          const site = await client.sites.get(siteUid);
          return {
            content: [{ type: "text", text: JSON.stringify(site, null, 2) }],
          };
        }

        case "datto_list_components": {
          const params = args as { name?: string; max?: number };
          const max = params.max || 50;
          const nameFilter = params.name?.trim().toLowerCase();

          let matches: Component[];
          let totalMatched: number;

          if (nameFilter) {
            // Filter across every page before truncating — otherwise a
            // match on (say) page 5 of the catalogue would be missed just
            // because non-matching components on earlier pages filled max.
            const allMatches: Component[] = [];
            for await (const component of client.account.componentsAll()) {
              if (component.name?.toLowerCase().includes(nameFilter)) {
                allMatches.push(component);
              }
            }
            totalMatched = allMatches.length;
            matches = allMatches.slice(0, max);
          } else {
            matches = await collectItems(client.account.componentsAll(), max);
            totalMatched = matches.length;
          }

          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    totalMatched,
                    returned: matches.length,
                    components: matches.map(toComponentMatch),
                  },
                  null,
                  2
                ),
              },
            ],
          };
        }

        case "datto_run_quickjob": {
          const { deviceUid, jobName, componentUid, variables } = args as {
            deviceUid: string;
            jobName: string;
            componentUid: string;
            variables?: Record<string, string>;
          };

          // Public inputSchema keeps `variables` as a friendly key/value map
          // (a nicer calling convention for an LLM) — convert to the array
          // of {name, value} pairs the live API actually requires. See the
          // QuickJobRequestBody comment above for why this nesting exists.
          const jobRequest: QuickJobRequestBody = {
            // Datto records the API account as the job's creator and offers no
            // way to override it, so the caller's identity goes in the name -
            // the one field that reaches the console's activity list. No-op
            // when no gateway supplied one.
            jobName: attributeJobName(jobName, requestContext?.callerUpn),
            jobComponent: {
              componentUid,
              variables: Object.entries(variables ?? {}).map(
                ([name, value]) => ({ name, value })
              ),
            },
          };

          const result = await client.devices.createQuickJob(
            deviceUid,
            // The published library type for this parameter is the wrong
            // flat shape — see the QuickJobRequestBody comment above.
            jobRequest as unknown as QuickJobRequest
          );
          return {
            content: [
              { type: "text", text: JSON.stringify(result ?? {}, null, 2) },
            ],
          };
        }

        case "datto_get_job": {
          const { jobUid } = args as { jobUid: string };
          const job = await client.jobs.get(jobUid);
          return {
            content: [
              { type: "text", text: JSON.stringify(job ?? {}, null, 2) },
            ],
          };
        }

        case "datto_get_job_components": {
          const { jobUid } = args as { jobUid: string };
          const components = await client.jobs.components(jobUid);
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(components ?? [], null, 2),
              },
            ],
          };
        }

        case "datto_get_job_results": {
          const { jobUid, deviceUid } = args as {
            jobUid: string;
            deviceUid: string;
          };
          const result = await client.jobs.results(jobUid, deviceUid);
          return {
            content: [
              { type: "text", text: JSON.stringify(result ?? {}, null, 2) },
            ],
          };
        }

        case "datto_get_job_stdout": {
          const { jobUid, deviceUid } = args as {
            jobUid: string;
            deviceUid: string;
          };
          const stdout = await client.jobs.stdout(jobUid, deviceUid);
          return {
            content: [
              { type: "text", text: JSON.stringify(stdout ?? "", null, 2) },
            ],
          };
        }

        case "datto_get_job_stderr": {
          const { jobUid, deviceUid } = args as {
            jobUid: string;
            deviceUid: string;
          };
          const stderr = await client.jobs.stderr(jobUid, deviceUid);
          return {
            content: [
              { type: "text", text: JSON.stringify(stderr ?? "", null, 2) },
            ],
          };
        }

        // The activity log is read directly (see device-jobs.ts for why the
        // SDK's activityLogs resource can't be used); per-job outcomes go
        // through the SDK's jobs resource like datto_get_job_results.
        case "datto_list_device_jobs": {
          const { deviceUid, since, until, name: jobName, max } = args as {
            deviceUid: string;
            since?: string;
            until?: string;
            name?: string;
            max?: number;
          };
          const result = await listDeviceJobs(
            creds,
            deviceUid,
            (jobUid) => client.jobs.results(jobUid, deviceUid.trim()),
            { since, until, name: jobName, max }
          );
          return {
            content: [
              { type: "text", text: JSON.stringify(result, null, 2) },
            ],
          };
        }

        case "datto_get_device_audit": {
          const { deviceUid, auditType = "full" } = args as {
            deviceUid: string;
            auditType?: "full" | "software";
          };

          let audit;
          if (auditType === "software") {
            audit = await client.audit.deviceSoftware(deviceUid);
          } else {
            audit = await client.audit.device(deviceUid);
          }

          return {
            content: [
              { type: "text", text: JSON.stringify(audit ?? {}, null, 2) },
            ],
          };
        }

        // Not wrapped by the SDK yet (see src/patches.ts's header comment) -
        // these two call Datto RMM's v2 patch endpoints directly rather than
        // through `client`.
        case "datto_get_device_patches": {
          const { deviceUid, installStatus, max } = args as {
            deviceUid: string;
            installStatus?: InstallStatus;
            max?: number;
          };
          const result = await getDevicePatches(creds, deviceUid, { installStatus, max });
          return {
            content: [
              { type: "text", text: JSON.stringify(result ?? {}, null, 2) },
            ],
          };
        }

        case "datto_get_site_patches": {
          const { siteUid, installStatus, max, includeDescriptions } = args as {
            siteUid: string;
            installStatus?: InstallStatus;
            max?: number;
            includeDescriptions?: boolean;
          };
          const result = await getSitePatches(creds, siteUid, { installStatus, max, includeDescriptions });
          return {
            content: [
              { type: "text", text: JSON.stringify(result ?? {}, null, 2) },
            ],
          };
        }

        case "datto_list_activity_logs": {
          const params = args as {
            from?: string;
            until?: string;
            entities?: string[];
            categories?: string[];
            actions?: string[];
            siteIds?: number[];
            userIds?: number[];
            searchQuery?: string;
            order?: "asc" | "desc";
            size?: number;
            cursor?: string;
          };
          const result = await listActivityLogs(creds, params);
          return {
            content: [
              { type: "text", text: JSON.stringify(result, null, 2) },
            ],
          };
        }

        case "datto_list_users": {
          const result = await listUsers(creds);
          return {
            content: [
              { type: "text", text: JSON.stringify(result, null, 2) },
            ],
          };
        }

        case "datto_find_device_by_mac": {
          const { macAddress } = args as { macAddress: string };
          const devices = await findDevicesByMacAddress(creds, macAddress);
          const matches = (devices ?? []).map(toDeviceMatch);

          if (matches.length === 0) {
            return {
              content: [
                {
                  type: "text",
                  text: `No devices found with MAC address "${macAddress}".`,
                },
              ],
              isError: true,
            };
          }

          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({ count: matches.length, devices: matches }, null, 2),
              },
            ],
          };
        }

        case "datto_list_site_network_interfaces": {
          const { siteUid, max } = args as { siteUid: string; max?: number };
          const result = await listSiteNetworkInterfaces(creds, siteUid, max);
          return {
            content: [
              { type: "text", text: JSON.stringify(result, null, 2) },
            ],
          };
        }

        case "datto_get_esxi_host_audit": {
          const { deviceUid } = args as { deviceUid: string };
          const audit = await getEsxiHostAudit(creds, deviceUid);
          return {
            content: [
              { type: "text", text: JSON.stringify(audit ?? {}, null, 2) },
            ],
          };
        }

        case "datto_set_device_udf": {
          const { deviceUid, udf } = args as {
            deviceUid: string;
            udf: unknown;
          };
          const uid = parseDeviceUid(deviceUid);
          const fields = parseUdfFields(udf);
          // Datto documents a bare 200 with no body for this endpoint, so
          // confirm from the validated inputs rather than the response.
          await client.devices.setUdf(uid, fields);
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  { deviceUid: uid, updated: fields },
                  null,
                  2
                ),
              },
            ],
          };
        }

        default:
          return {
            content: [{ type: "text", text: `Unknown tool: ${name}` }],
            isError: true,
          };
      }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text", text: `Error: ${message}` }],
          isError: true,
        };
      }
    })();

    return applyUntrustedContentMarkers(name, result);
  });

  return server;
}
