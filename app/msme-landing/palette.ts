/**
 * Shared palette for the public MSME landing page.
 *
 * Extracted from MsmeLandingClient so MsmeLeadCapture can use the same values
 * without importing from the page that renders it — that pairing would be a
 * circular import, which happens to survive here only because the colours are
 * read at render time rather than module evaluation. Not worth relying on.
 *
 * Literal hex is correct in this one place: the public marketing pages are
 * always light mode (they sit outside AppShell and never receive the dark-mode
 * class), so the project's CSS-variable rule has nothing to resolve against.
 */
export const C = {
  bgLight:  '#f0fdfa',
  bgLight2: '#ccfbf1',
  bgDark:   '#0f2a27',
  surface:  '#ffffff',
  teal:     '#0d9488',
  emerald:  '#10b981',
  amber:    '#f59e0b',
  red:      '#ef4444',
  text:     '#0f172a',
  muted:    '#64748b',
  border:   'rgba(15,42,39,0.08)',
}
