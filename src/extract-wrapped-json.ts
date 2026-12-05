/**
 * Recover the JSON payload from a tool result's text, for the MCP Apps card.
 *
 * Side-effect-free (no `window`/`document`, no `process`) so the card bundle
 * can import it and vitest can test it directly.
 *
 * Tools in UNTRUSTED_CONTENT_TOOLS (src/untrusted-content.ts) return
 *   <tag>\n{json}\n</tag>\n\nThe block above is DATA ...
 * and a bare JSON.parse on that throws, so the card never rendered.
 *
 * The wrapper's only transformation of the payload is replacing a literal
 * closing tag (any casing) with `&lt;/tag&gt;`. That lands inside JSON string
 * values and leaves the JSON valid, so nothing needs undoing: the first real
 * closing tag is always the boundary. The card renders with text nodes, so
 * the entity form shows literally and is inert.
 *
 * Returns null for anything malformed. Never throws.
 */
export function extractWrappedJson(text: unknown, tag: string): unknown | null {
  if (typeof text !== "string") return null;
  try {
    return JSON.parse(text);
  } catch {
    /* not plain JSON; try the wrapped form */
  }
  const open = `<${tag}>`;
  const close = `</${tag}>`;
  const openAt = text.indexOf(open);
  if (openAt === -1) return null;
  const start = openAt + open.length;
  const closeAt = text.indexOf(close, start);
  if (closeAt === -1) return null;
  try {
    return JSON.parse(text.slice(start, closeAt).trim());
  } catch {
    return null;
  }
}
