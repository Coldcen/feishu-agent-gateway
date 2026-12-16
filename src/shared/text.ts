/**
 * Cut strings by UTF-16 length without splitting a surrogate pair.
 *
 * `String.prototype.slice` counts code units, so a cut that lands between the two halves of an
 * emoji or a rare CJK character leaves a lone surrogate, which Feishu renders as `�` or rejects.
 * These keep the same length budget and move the cut one unit inward when it would split a pair.
 *
 * @module src/shared/text
 */

const isHigh = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLow = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/** The first `max` code units of `text`, never ending on half a pair. */
export function headUnits(text: string, max: number): string {
  if (text.length <= max) return text;
  const end = Math.max(0, max);
  return end > 0 && isHigh(text.charCodeAt(end - 1)) ? text.slice(0, end - 1) : text.slice(0, end);
}

/** The last `max` code units of `text`, never starting on half a pair. */
export function tailUnits(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 0) return '';
  const start = text.length - max;
  return isLow(text.charCodeAt(start)) ? text.slice(start + 1) : text.slice(start);
}
