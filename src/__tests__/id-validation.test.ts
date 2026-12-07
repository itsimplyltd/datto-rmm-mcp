/**
 * DRMM-002: every id a tool accepts must be validated before any SDK or
 * network call, because the client library puts ids into URL paths verbatim.
 *
 * Drives real tools/call round-trips through the Worker entrypoint with the
 * global fetch replaced by a spy. A rejected call must never touch it (not
 * even for the OAuth token exchange).
 *
 * The tool list is derived from the registered tools' input schemas: a new
 * tool with an id-like property that is not declared in ID_FIELDS fails here.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import worker from "../worker.js";
import {
  ID_FIELDS,
  isIdLikeField,
  redactSecrets,
  redactSecretsInText,
  validateToolIds,
} from "../utils/ids.js";

const ENV = { DATTO_API_KEY: "test-key", DATTO_API_SECRET: "test-secret" };
const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

type RpcResult = {
  tools?: Array<{
    name: string;
    inputSchema: { properties?: Record<string, unknown>; required?: string[] };
  }>;
  content?: Array<{ type: string; text?: string }>;
  isError?: boolean;
};

async function rpc(method: string, params?: unknown): Promise<RpcResult> {
  const res = await worker.fetch(
    new Request("http://worker.local/mcp", {
      method: "POST",
      headers: {
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    ENV
  );
  return ((await res.json()) as { result: RpcResult }).result;
}

function spyFetch(handler?: (url: string) => unknown) {
  const spy = vi.fn(async (input: unknown) => {
    const url = String(input);
    if (url.endsWith("/auth/oauth/token")) {
      return new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify(handler ? handler(url) : {}), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });
  globalThis.fetch = spy as unknown as typeof fetch;
  return spy;
}

// Invented ids only. DEVICE_UID has the non-RFC version/variant nibbles real device UIDs have.
const DEVICE_UID = "aaaaaaaa-0001-1496-3e70-000000000001";
const STD_UID = "bbbbbbbb-0001-4000-8000-000000000001";
const GOOD: Record<string, unknown> = {
  siteUid: STD_UID,
  deviceUid: DEVICE_UID,
  alertUid: "eeeeeeee-0001-4000-8000-000000000001",
  jobUid: "cccccccc-0001-4000-8000-000000000001",
  componentUid: "dddddddd-0001-4000-8000-000000000001",
  macAddress: "aa:bb:cc:dd:ee:ff",
  siteIds: [1, 2],
  userIds: [3],
};

const ATTACKS = ["../x", "%2e%2e/x", "a?b", "a#b", "a/b", "../a/b?c#d"];

const tools = (await rpc("tools/list")).tools ?? [];

/** Valid values for a tool's required args, so only the field under test is bad. */
function baseArgs(tool: (typeof tools)[number]): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  for (const key of tool.inputSchema.required ?? []) {
    args[key] = key in GOOD ? GOOD[key] : "x";
  }
  return args;
}

describe("id-field table covers the registered tools", () => {
  it("registers tools", () => {
    expect(tools.length).toBeGreaterThan(10);
  });

  it.each(tools.map((t) => [t.name, t] as const))(
    "%s: every id-like property is declared in ID_FIELDS (and vice versa)",
    (name, tool) => {
      const idLike = Object.keys(tool.inputSchema.properties ?? {})
        .filter(isIdLikeField)
        .sort();
      const declared = Object.keys(ID_FIELDS[name] ?? {}).sort();
      expect(declared).toEqual(idLike);
    }
  );

  it("ID_FIELDS names no tool that is not registered", () => {
    const names = new Set(tools.map((t) => t.name));
    for (const name of Object.keys(ID_FIELDS)) expect(names.has(name)).toBe(true);
  });
});

const cases = tools.flatMap((tool) =>
  Object.entries(ID_FIELDS[tool.name] ?? {}).flatMap(([field, kind]) => {
    const bad: unknown[] =
      kind === "intList"
        ? [...ATTACKS.map((a) => [a]), [0], [-1], [1.5], ["1"], "1"]
        : ATTACKS;
    return bad.map((value) => [tool.name, field, value, tool] as const);
  })
);

describe("malformed ids are rejected before any request", () => {
  it.each(cases)("%s rejects %s = %j without calling fetch", async (name, field, value, tool) => {
    const spy = spyFetch();
    const result = await rpc("tools/call", {
      name,
      arguments: { ...baseArgs(tool), [field]: value },
    });
    expect(result.isError).toBe(true);
    const text = result.content?.[0]?.text ?? "";
    expect(text).toMatch(new RegExp(`invalid ${field}`));
    if (typeof value === "string") expect(text).not.toContain(value);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("well-formed ids are accepted", () => {
  it.each(tools.filter((t) => ID_FIELDS[t.name]).map((t) => [t.name, t] as const))(
    "%s passes validation with realistic ids",
    async (name, tool) => {
      const args: Record<string, unknown> = baseArgs(tool);
      for (const field of Object.keys(ID_FIELDS[name])) args[field] = GOOD[field];
      expect(validateToolIds(name, args)).toBeNull();
      spyFetch();
      const result = await rpc("tools/call", { name, arguments: args });
      expect(result.content?.[0]?.text ?? "").not.toMatch(/invalid \w+\. Nothing was queried/);
    }
  );

  it("sends a non-RFC device UID through to the request path", async () => {
    const spy = spyFetch(() => ({ uid: DEVICE_UID }));
    const result = await rpc("tools/call", {
      name: "datto_get_device",
      arguments: { deviceUid: DEVICE_UID },
    });
    expect(result.isError).toBeFalsy();
    const urls = spy.mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.endsWith(`/v2/device/${DEVICE_UID}`))).toBe(true);
  });

  it.each([
    ["aa:bb:cc:dd:ee:ff", "AABBCCDDEEFF"],
    ["AA-BB-CC-DD-EE-FF", "AABBCCDDEEFF"],
    ["aabbccddeeff", "AABBCCDDEEFF"],
  ])("normalises MAC %s", async (input, expected) => {
    const spy = spyFetch(() => []);
    await rpc("tools/call", { name: "datto_find_device_by_mac", arguments: { macAddress: input } });
    const urls = spy.mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.endsWith(`/v2/device/macAddress/${expected}`))).toBe(true);
  });

  it("accepts positive integer id lists", () => {
    expect(validateToolIds("datto_list_activity_logs", { siteIds: [1, 22], userIds: [3] })).toBeNull();
  });
});

describe("secret redaction in tool results", () => {
  it("redacts apiSecretKey and the apiKey beside it at any depth", () => {
    const out = redactSecrets({ a: [{ b: { apiKey: "k", apiSecretKey: "s" } }] });
    expect(out).toEqual({ a: [{ b: { apiKey: "[REDACTED]", apiSecretKey: "[REDACTED]" } }] });
  });

  it("leaves a lone apiKey (no secret beside it) alone", () => {
    expect(redactSecrets({ apiKey: "k" })).toEqual({ apiKey: "k" });
  });

  it("redacts non-JSON text by pattern", () => {
    const out = redactSecretsInText('note: {"apiKey":"k","apiSecretKey":"s"} trailing');
    expect(out).not.toMatch(/"k"|"s"/);
    expect(out).toContain("[REDACTED]");
  });

  it("redacts in a real tool result", async () => {
    spyFetch(() => ({
      status: "ok",
      nested: { apiKey: "invented-key", apiSecretKey: "invented-secret" },
    }));
    const result = await rpc("tools/call", {
      name: "datto_get_job",
      arguments: { jobUid: GOOD.jobUid },
    });
    const text = result.content?.[0]?.text ?? "";
    expect(text).toContain("[REDACTED]");
    expect(text).not.toContain("invented-key");
    expect(text).not.toContain("invented-secret");
  });
});
