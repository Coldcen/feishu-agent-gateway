/**
 * Helpers more than one command family needs.
 *
 * Deliberately tiny. A handler that reaches for a shared helper is usually a handler that has not been
 * separated cleanly, so this file is a signal as much as a utility: it should stay nearly empty.
 *
 * @module src/channels/feishu/commands/handlers/shared
 */

export function clampPage(value, pages) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(pages, n);
}
