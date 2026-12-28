/**
 * Names the person behind a quick job.
 *
 * Datto has no per-user API identity: every job created here is recorded
 * against one shared API account. The gateway sends the signed-in user in
 * X-Mcp-User-Upn, and this puts it at the start of the job name, which is the
 * only field of a quick job that a person can read back in Datto.
 */

/** Set by the gateway, which strips any copy the client sent, and signed by it. */
export const REQUESTER_HEADER = "x-mcp-user-upn";

const TAG = "[MCP: ";

/**
 * The user name from the header, or undefined when it is missing or is not one
 * plain user name. Node joins repeated headers with ", ", which fails here too.
 */
export function parseRequester(value: string | undefined): string | undefined {
  const name = value?.trim();
  return name && /^[^\s@,[\]]+@[^\s@,[\]]+$/.test(name) && name.length <= 254 ? name : undefined;
}

/**
 * "[MCP: user@example.com] Restart Service". The tag comes first so a long name
 * cannot push it out of sight, and a tag inside the caller's own text is
 * defused, so the first one is always ours.
 */
export function attributedJobName(jobName: string, requester: string): string {
  const own = String(jobName ?? "")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\[(\s*MCP\s*:)/gi, "($1")
    .trim();
  return `${TAG}${requester}] ${own}`.trim();
}
