/**
 * The code-change block under the answer, above 「任务已完成」.
 *
 * A light card, not a ruled table: 「编辑了 N 个文件」 with the turn's green `+` / red `-` on that
 * same line, then one quiet row per file. A file with no measured lines is listed by path only —
 * a missing count is not drawn as zero.
 *
 * @module src/channels/feishu/cards/process/codeblock
 */

import { escapeMarkdown, faint, tone } from '../design/primitives.js';

import { compactChangePath } from './detail.js';
import { layoutProfileFor } from './shared.js';

export const CODE_CHANGES_ELEMENT_ID = 'code_changes';

function editedTitle(total, added, deleted) {
  const marks = [];
  if (Number.isFinite(added) && added > 0) marks.push(tone('sc_green', `+${added}`));
  if (Number.isFinite(deleted) && deleted > 0) marks.push(tone('sc_red', `-${deleted}`));
  const counts = marks.length ? ` ${marks.join(' ')}` : '';
  return `编辑了 ${total} 个文件${counts}`;
}

function changeTotals(changes, files) {
  if (Number.isFinite(changes?.added) || Number.isFinite(changes?.deleted)) {
    return {
      added: Number.isFinite(changes.added) ? changes.added : undefined,
      deleted: Number.isFinite(changes.deleted) ? changes.deleted : undefined,
    };
  }
  let added = 0;
  let deleted = 0;
  let any = false;
  for (const file of files) {
    if (Number.isFinite(file?.added)) {
      added += file.added;
      any = true;
    }
    if (Number.isFinite(file?.deleted)) {
      deleted += file.deleted;
      any = true;
    }
  }
  return any ? { added, deleted } : {};
}

function countMark(file, key, sign, color) {
  if (file?.binary || !Number.isFinite(file?.[key]) || file[key] <= 0) return '';
  return tone(color === 'green' ? 'sc_green' : 'sc_red', `${sign}${file[key]}`);
}

function fileLine(file, clientType, cwd?: string) {
  const profile = layoutProfileFor(clientType);
  const path = compactChangePath(file.display || file.path || '', profile.maxChangePathChars ?? 48, cwd);
  const name = escapeMarkdown(path || '（未知文件）');
  const marks = [countMark(file, 'added', '+', 'green'), countMark(file, 'deleted', '-', 'red')].filter(Boolean);
  return marks.length ? `${name} ${marks.join(' ')}` : name;
}

/**
 * The list of files this turn changed, or nothing when it changed none.
 *
 * @param {{files?: object[], total?: number, added?: number, deleted?: number}} [changes]
 */
export function codeChangesElement(changes, options: any = {}) {
  const files = Array.isArray(changes?.files) ? changes.files : [];
  if (files.length === 0) return undefined;
  const profile = layoutProfileFor(options.clientType);
  const maxFiles = profile.maxChangedFiles ?? 6;
  const visible = files.slice(0, maxFiles);
  const total = changes.total ?? files.length;
  const totals = changeTotals(changes, files);
  const elements: any[] = [
    {
      tag: 'markdown',
      element_id: 'code_title',
      content: editedTitle(total, totals.added, totals.deleted),
      text_size: 'notation',
    },
  ];
  visible.forEach((file, index) => {
    elements.push({
      tag: 'markdown',
      element_id: `code_file_${index}`,
      content: fileLine(file, options.clientType, options.cwd),
      text_size: 'notation',
    });
  });
  if (total > maxFiles) {
    elements.push({
      tag: 'markdown',
      element_id: 'code_more',
      content: faint(`另有 ${total - maxFiles} 个文件`),
      text_size: 'notation',
    });
  }
  return {
    tag: 'interactive_container',
    element_id: CODE_CHANGES_ELEMENT_ID,
    width: 'fill',
    height: 'auto',
    corner_radius: '8px',
    has_border: true,
    border_color: 'sc_border',
    background_style: 'sc_panel',
    padding: '8px 12px 8px 12px',
    margin: '8px 0px 4px 0px',
    direction: 'vertical',
    vertical_spacing: '4px',
    behaviors: [],
    elements,
  };
}
