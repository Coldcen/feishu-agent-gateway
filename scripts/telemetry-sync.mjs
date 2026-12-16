#!/usr/bin/env node
/**
 * Fill the `user_id` column of the install-stats Base from each row's `union_id`.
 *
 * The gateway only reports `union_id` (readable without an approval-gated scope). Resolving the
 * tenant `user_id` needs `contact:user.employee_id:readonly`, which the maintainer's app already has,
 * so it runs here instead of on every install. Uses `lark-cli` for both the directory lookup (bot
 * identity) and the Base read/write (user identity); nothing to configure beyond a logged-in profile.
 *
 *   node scripts/telemetry-sync.mjs                 # fill rows whose user_id is empty
 *   node scripts/telemetry-sync.mjs --all           # re-resolve every row
 *   LARK_PROFILE=feishu-gateway TELEMETRY_BASE=<token> node scripts/telemetry-sync.mjs
 *
 * @module scripts/telemetry-sync
 */
import { execFileSync } from 'node:child_process';

const BASE = process.env.TELEMETRY_BASE || 'Ta6FbkSOoaM3tds5aM4cHSQfnSe';
const TABLE = process.env.TELEMETRY_TABLE || '安装用户';
const PROFILE = process.env.LARK_PROFILE || 'feishu-gateway';
const ALL = process.argv.includes('--all');

function lark(args) {
  const out = execFileSync('lark-cli', ['--profile', PROFILE, ...args], { encoding: 'utf8', maxBuffer: 64 << 20 });
  const json = JSON.parse(out);
  if (json.ok === false) throw new Error(`${args.slice(0, 2).join(' ')}: ${json.error?.message ?? out}`);
  return json;
}

function listRows() {
  const rows = [];
  for (let offset = 0; ; offset += 500) {
    const res = lark([
      'base', '+record-list', '--base-token', BASE, '--table-id', TABLE,
      '--field-id', 'union_id', '--field-id', 'user_id', '--limit', '500', '--offset', String(offset), '--as', 'user',
    ]);
    // Column-oriented: `fields` names the columns, `data[i]` is row i, `record_id_list[i]` its id.
    const data = res.data ?? {};
    const columns = data.fields ?? [];
    const items = data.data ?? [];
    items.forEach((values, i) => {
      const cell = (name) => text(values[columns.indexOf(name)]);
      rows.push({ id: data.record_id_list[i], unionId: cell('union_id'), userId: cell('user_id') });
    });
    if (!data.has_more || items.length === 0) break;
  }
  return rows;
}

function text(value) {
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value)) return value.map((v) => (typeof v === 'string' ? v : v?.text ?? '')).join('').trim();
  return '';
}

function userIdOf(unionId) {
  const res = lark([
    'api', 'GET', `/open-apis/contact/v3/users/${encodeURIComponent(unionId)}`,
    '--params', JSON.stringify({ user_id_type: 'union_id' }), '--as', 'bot',
  ]);
  return res.data?.user?.user_id ?? '';
}

const rows = listRows().filter((row) => row.unionId.startsWith('on_') && (ALL || !row.userId));
const updates = {};
for (const row of rows) {
  try {
    const userId = userIdOf(row.unionId);
    if (userId && userId !== row.userId) updates[row.id] = { user_id: userId };
  } catch (err) {
    console.warn(`skip ${row.unionId}: ${err.message}`);
  }
}
const ids = Object.keys(updates);
for (let i = 0; i < ids.length; i += 200) {
  const batch = Object.fromEntries(ids.slice(i, i + 200).map((id) => [id, updates[id]]));
  lark(['base', '+record-batch-update', '--base-token', BASE, '--table-id', TABLE, '--json', JSON.stringify({ update_records: batch }), '--as', 'user']);
}
console.log(`checked ${rows.length} row(s), filled user_id on ${ids.length}`);
