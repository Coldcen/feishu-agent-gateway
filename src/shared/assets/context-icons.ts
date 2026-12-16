/**
 * The two header glyphs — the workspace folder and the git branch — as inlined 56x56 PNGs,
 * displayed at 14px: the 4x source keeps them sharp on Retina desktops and phones.
 *
 * Drawn, not imported: they belong to the card's own line-icon system, at the `sc_faint` grey the
 * environment line's text uses, so the icon and the words sit at one visual weight. Inlined for the
 * reason every asset here is inlined: a built artefact carries no loose files.
 *
 * Regenerate with `node scripts/context-icons.mjs`.
 *
 * @module src/shared/assets/context-icons
 */

/** Context icon key to an inlined 56x56 PNG, base64. Rendered at 14px (4x density). */
export const CONTEXT_ICON_PNG_BASE64: Record<string, string[]> = {
  'folder': [
    'iVBORw0KGgoAAAANSUhEUgAAADgAAAA4CAYAAACohjseAAAA/UlEQVR42u3Z0Q2DIBSFYUZgBEZw',
    'hI7gKB3BDXzqazsCIzgCIzhCR2gx4clA08Il3rb/Sc6jhg9BEzGGEEIIIf+d+XKdYpeK3mLtN+Ae',
    'DQ1qkXFgp0acXuQ2oNhVCKgPmfbQfpA+Ldl3es8hteCG1sGle+SQk9a9ZysnKosUrmsGCq8G6W6T',
    'OBwCFPrUyCKlgemeQQ2yE9B22Hu5SfOHADt+q/fI5WeAhbECBAgQIECAAAECBAgQIECAAAECBKgE',
    'GDsqBfoaoCv8NXbKcOeqH78vLl4rz+p7te0hZB6/9o6fLgHpY+yenWvXeekQU1ND62Z26c2qsoYQ',
    'QkinPAGpb3huyPjD5gAAAABJRU5ErkJggg==',
  ],
  'git-branch': [
    'iVBORw0KGgoAAAANSUhEUgAAADgAAAA4CAYAAACohjseAAABuUlEQVR42u2a3a3DIAyFM0JH6AgZ',
    'ISNkhIzQEdggT/f1MgIjZISMwAgZoSUS96pC0KaA7dMIS35KdOIv/NrQdc2aNWuGbPPP79X5zbl2',
    'vjhXzkc0zdxAZuf3hFvnPYJmLtz6IpBnHyU1KVou9G3vchKaJeMj9lHtx4qNPePWLAG8RT7WB++Y',
    '8I9za5YA6nd/MtEiV07NEsAl+IhKvBcGM3BqlgCqcOqOvDOFwXBrlgCOkT9p/rqLD2QLnq/cmqWQ',
    '9oMpffdJQrMEsP8gECOlWaOrbu8CcX6R1Kyx6OvY+MjtQhSaFEvHgKiJBridHfB+WsB9EmHZlgkC',
    'jiy7FkHAMDdczgZoj2y+vxIwtqlmq8NQA/rJxUJ1z8qAhr3AxAUYyeoxWq8U0O89V9bKGQegB1Mv',
    'soehQ7GjgB5qSow1nmS2EuBeBhx8Cyn//EjGbsWXhIOAOT6zJbLMgBpmMqkIaPxYvKCDpcoL/+vY',
    '0/neBDUzfl2BCL1siAaIU6Ql6po4ZXYCQJyDEqYlQcFXxQrTGrnDSiJAnONmwsUd48IAISTGlQ9i',
    'SIxLO4ItiZnbZY5J+YtzzZo1ayZhD6Mc+FfHUfJ/AAAAAElFTkSuQmCC',
  ],
};

/** The PNG bytes for one context icon, or undefined when the name has no glyph. */
export function contextIconPng(name: string): Buffer | undefined {
  const chunks = CONTEXT_ICON_PNG_BASE64[String(name ?? '')];
  return chunks ? Buffer.from(chunks.join(''), 'base64') : undefined;
}
