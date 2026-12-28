/**
 * Datto records every quick job against one shared API account, so the job name
 * has to say who asked. Unit tests, then the real HTTP server in gateway mode.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { attributedJobName, parseRequester } from "../job-requester.js";
import { v3Header } from "./helpers/s2s-signers.js";

const SECRET = "requester-test-secret-0123456789abcdef0123456789";
const PORT = 47031;
const BASE = `http://127.0.0.1:${PORT}`;
const DEVICE = "aaaaaaaa-0456-1496-3e70-000000000456";
const USER = "jane.smith@example.test";
const CREDS = {
  "x-datto-api-key": "test-api-key",
  "x-datto-api-secret": "test-api-secret",
  "x-datto-platform": "concord",
};
const realFetch = globalThis.fetch;

describe("parseRequester", () => {
  it("accepts one user name, trimmed", () => {
    expect(parseRequester(` ${USER} `)).toBe(USER);
    expect(parseRequester("jane.o'neil_ext#EXT#@example.test")).toBe("jane.o'neil_ext#EXT#@example.test");
  });
  it.each([undefined, "", "  ", "jane", `${USER}, bob@example.test`, "a] b@example.test", "a]@example.test", "a@b\n@c", `${"a".repeat(250)}@example.test`])(
    "refuses %j", (value) => { expect(parseRequester(value)).toBeUndefined(); });
});

describe("attributedJobName", () => {
  it("puts the user first", () => {
    expect(attributedJobName("Restart Service", USER)).toBe(`[MCP: ${USER}] Restart Service`);
  });
  it.each(["[MCP: bob@example.test] Restart", "[mcp:bob@example.test] Restart", "x [ MCP : bob@example.test] y"])(
    "leaves only our own tag when the caller writes %j", (name) => {
      expect(attributedJobName(name, USER).match(/\[\s*MCP\s*:/gi)).toHaveLength(1);
      expect(attributedJobName(name, USER).startsWith(`[MCP: ${USER}] `)).toBe(true);
    });
  it("flattens line breaks, so the tag cannot be moved off the first line", () => {
    expect(attributedJobName("\r\n\r\nRestart\nnow", USER)).toBe(`[MCP: ${USER}] Restart now`);
  });
  it("still names the user when the job name is empty", () => {
    expect(attributedJobName("", USER)).toBe(`[MCP: ${USER}]`);
  });
});

describe("gateway mode over HTTP", () => {
  const sent: { jobName: string }[] = [];

  beforeAll(async () => {
    vi.resetModules();
    Object.assign(process.env, {
      MCP_TRANSPORT: "http", AUTH_MODE: "gateway", MCP_HTTP_PORT: String(PORT),
      MCP_HTTP_HOST: "127.0.0.1", CONDUIT_S2S_SECRET: SECRET, ITSL_S2S_MIN_VERSION: "3",
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    await import("../index.js");
    await vi.waitFor(async () => { expect((await realFetch(`${BASE}/health`)).ok).toBe(true); }, 5000);
    // Datto itself is stubbed: only these two calls may leave the server.
    globalThis.fetch = vi.fn(async (input, init) => {
      const url = String(input);
      const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
      if (url.includes("/auth/oauth/token")) return json({ access_token: "fake", token_type: "bearer", expires_in: 3600 });
      if (url.endsWith(`/api/v2/device/${DEVICE}/quickjob`)) {
        sent.push(JSON.parse(String(init?.body)));
        return json({ job: { uid: "cccccccc-0123-4000-8000-000000000123" } });
      }
      throw new Error(`Unstubbed fetch in test: ${url}`);
    }) as typeof fetch;
    return () => { globalThis.fetch = realFetch; vi.restoreAllMocks(); };
  });
  afterEach(() => { sent.length = 0; });

  async function runJob(who: Record<string, string>, signed = who, jobName = "Restart Service") {
    const body = JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "datto_run_quickjob", arguments: { deviceUid: DEVICE, jobName, componentUid: "dddddddd-0789-4000-8000-000000000789" } },
    });
    const res = await realFetch(`${BASE}/mcp`, {
      method: "POST", body,
      headers: {
        "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...CREDS, ...who,
        "x-gateway-s2s": v3Header(SECRET, { aud: "datto", body, headers: { ...CREDS, ...signed } }),
      },
    });
    return { status: res.status, body: res.status === 200 ? await res.json() as { result: { isError?: boolean; content: { text: string }[] } } : null };
  }

  it("names the signed-in user on the job sent to Datto", async () => {
    const res = await runJob({ "x-mcp-user-upn": USER });
    expect(res.body?.result.isError).toBeFalsy();
    expect(sent.map((j) => j.jobName)).toEqual([`[MCP: ${USER}] Restart Service`]);
  });

  it("creates no job when the gateway names nobody, or not one plain user", async () => {
    for (const who of [{}, { "x-mcp-user-upn": "not a user" }]) {
      const res = await runJob(who as Record<string, string>);
      expect(res.body?.result.isError).toBe(true);
      expect(res.body?.result.content[0].text).toContain("did not say who is asking");
    }
    expect(sent).toEqual([]);
  });

  it("refuses the request when the user header is not covered by the signature", async () => {
    expect((await runJob({ "x-mcp-user-upn": USER }, {})).status).toBe(401);
    expect((await runJob({ "x-mcp-user-upn": USER }, { "x-mcp-user-upn": "bob@example.test" })).status).toBe(401);
    expect(sent).toEqual([]);
  });
});
