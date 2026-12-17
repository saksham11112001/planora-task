/**
 * Escapes a string for interpolation into HTML text or a quoted attribute.
 *
 * WHY THIS IS A SHARED MODULE
 *   The same five-character replacement was written inline in
 *   app/api/tasks/email-action/route.ts, and tests/emailActionEscape.test.ts
 *   carries a hand-copied duplicate with the comment "if that one changes, this
 *   must too". A security primitive kept in sync by comment is one edit away
 *   from drifting. This is the version to import.
 *
 * NO IMPORTS, ON PURPOSE — bare Node cannot resolve the `@/` alias, so keeping
 * this dependency-free is what lets tests/escapeHtml.test.ts cover it.
 */

const REPLACEMENTS: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}

/**
 * `&` must be replaced first or it would double-escape the entities produced by
 * the others; doing it in one pass over a character class avoids that ordering
 * problem entirely.
 *
 * Covers HTML text and quoted attribute values. It does NOT make a string safe
 * inside a `<script>` block, an unquoted attribute, a `style` attribute or a
 * `href` — those need their own handling. Do not reach for this there.
 */
export function escapeHtml(value: unknown): string {
  if (value === null || value === undefined) return ''
  return String(value).replace(/[&<>"']/g, c => REPLACEMENTS[c])
}
