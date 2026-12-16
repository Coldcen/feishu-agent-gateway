/**
 * The `/mode` picker: the Agent preset, and when it can change.
 *
 * One card family of the picker module; see `./shared.js` for the scope, the tag and the page sizes, and
 * `../picker.js` for why these are files at all.
 *
 * @module src/channels/feishu/cards/picker/preset
 */

import { ACTION_EXECUTE_PLAN, ACTION_PRESET, PRESET_SELECT, PRESET_VIEW, PRESET_YOLO, withNonce } from '../design/actions.js';
import { REFRESH_TIP } from '../design/format.js';
import { callbackChip, chipRow, faint, footnote, ink, md, muted, noteColor, noteLine, panel, panelRow, plain, tone, truncatePlainText } from '../design/primitives.js';
import { themedCard } from '../design/shell.js';
import { menuBackChip, panelCloseChip, scopeOf } from './shared.js';

const APPROVAL_MODE_ITEMS: any[] = [
  {
    id: 'auto',
    label: '全部自动同意',
    desc: '免审批直接执行所有工具调用（默认，避免等待超时中断）',
  },
  {
    id: 'risk',
    label: '仅高危操作审批',
    desc: '常规操作自动同意，仅命中 rm -rf / git push -f / sudo 等高危特征时弹卡',
  },
  {
    id: 'manual',
    label: '每次操作需审批',
    desc: '每次工具调用弹审批卡，点一次「本会话都通过」放行本会话所有常规工具',
  },
];

// ── /mode: the Agent preset picker ─────────────────────────────────────────────────

/**
 * The `/mode` card: 标准模式 / PTC 模式 / 极简模式 / 创造模式, and whatever else the deployment
 * declares.
 *
 * A preset is a **composition** — which tools exist, which prompt sections are injected — and the Host
 * fixes it when the session is created. So the card says exactly that instead of implying a live
 * switch: for a conversation that has not started yet the choice applies immediately, and for one that
 * has, the choice is spent on the next 「新对话」. Showing the pending row is what makes that honest —
 * a card that silently accepted a click and changed nothing would be worse than no card.
 *
 * Each row is **a name and what that mode is for**, which is what the Web UI's own picker shows. The
 * copy comes with the preset: the Host's roster for a shipped preset carries only its id (see
 * `presetDisplayCopy` in `lib/commands/harness.js`), so a row without it would print the same id
 * twice. A row whose title is not its id prints the id as the second line instead, because
 * `/mode <id>` is still a thing to type.
 *
 * @param {object} input
 * @param {Array<{id: string, name?: string, description?: string, isDefault?: boolean}>} input.presets
 * @param {string} [input.active] The preset the bound session runs.
 * @param {string} [input.pending] The choice stored for this chat's next conversation.
 * @param {string} [input.defaultId] The deployment's default preset.
 * @param {number} [input.broken] Presets that failed to load, reported rather than offered.
 * @param {boolean} [input.appliesNow] Whether the bound session can still be rebound.
 * @param {'auto'|'risk'|'manual'} [input.approvalMode] Current tool approval policy.
 * @param {object} [input.scope]
 * @param {string} [input.note]
 * @param {'success'|'warning'|'error'} [input.noteTone]
 */
export function presetCard({
  presets = [],
  active,
  pending,
  defaultId,
  broken = 0,
  appliesNow = false,
  approvalMode,
  kiroGovernance,
  dshPlanMode,
  codexYolo,
  scope,
  note,
  noteTone,
}: any) {
  const elements: any[] = [];
  if (note) elements.push(noteLine(note, noteColor(noteTone)));

  if (presets.length === 0) {
    elements.push(
      panel([
        md(muted('本 Host 没有提供模式（Agent 预设）服务'), { size: 'normal' }),
        md(faint('模式由部署配置声明；这里没有读到任何预设，回复不受影响。'), { size: 'notation' }),
      ]),
    );
  }

  for (const preset of presets) {
    const isActive = preset.id === active;
    // A pending choice that equals the active preset is not news: the next conversation starts where
    // this one already is, and marking the same row 「当前」+「下次」 reads as a contradiction.
    const isPending = pending !== undefined && preset.id === pending && pending !== active;
    // Escaped for markdown surfaces; hover tips are plain_text and get the raw name, because a
    // backslash shown to a human is an implementation detail leaking.
    const rawLabel = String(preset.name || preset.id).slice(0, 32);
    const label = plain(preset.name || preset.id, 32);
    const marks = [
      isActive ? tone('sc_green', appliesNow ? '● 当前' : '● 当前会话') : undefined,
      isPending ? tone('sc_blue', '● 下次新对话') : undefined,
      !isActive && !isPending && preset.id === defaultId ? faint('默认') : undefined,
    ]
      .filter(Boolean)
      .join('  ');
    // The second line is the description, and only the description. It used to fall back to the id,
    // which — for a shipped preset, whose roster row carries no copy at all — put `standard` under
    // the title `standard`. The id is worth printing only when the **title** is not already it: a
    // custom preset named 「代码审查」 and nothing else still has to say what to type. `Boolean(name)`
    // rather than `name !== undefined`, so this agrees with the title above about an empty name.
    const named = Boolean(preset.name) && preset.name !== preset.id;
    const detail = preset.description
      ? muted(plain(preset.description, 90))
      : named
        ? faint(plain(preset.id, 40))
        : undefined;
    const body: any[] = [
      md(`**${ink(label)}**${marks ? `  ${marks}` : ''}`, { size: 'normal' }),
      ...(detail ? [md(detail, { size: 'notation' })] : []),
    ];
    const chips: any[] = [];
    // A row that is already the pending choice offers only its own undo when the session is locked;
    // when `appliesNow` is true (e.g. Cursor live mode switching or a blank conversation), any
    // non-active row can be switched to immediately.
    if (!isActive && (!isPending || appliesNow)) {
      chips.push(
        callbackChip(
          '切换',
          withNonce({ action: ACTION_PRESET, op: PRESET_SELECT, p: preset.id, ...scopeOf(scope) }),
          { hoverTip: appliesNow ? `立即切换到${rawLabel}` : `下次「新对话」使用${rawLabel}` },
        ),
      );
    }
    if (isPending) {
      chips.push(
        callbackChip(
          '取消',
          withNonce({ action: ACTION_PRESET, op: PRESET_SELECT, p: '', ...scopeOf(scope) }),
          { variant: 'ghost', hoverTip: '下次新对话回到默认模式' },
        ),
      );
    }
    elements.push(
      panelRow(body, chips, isActive ? { border: 'sc_green' } : isPending ? { border: 'sc_blue' } : {}),
    );
  }

  elements.push(
    footnote(
      appliesNow
        ? '这个对话还没有开始，切换立即生效。'
        : '模式在会话创建时确定，这里的选择用于下一次「新对话」。',
    ),
  );
  if (broken > 0) {
    elements.push(footnote(`另有 ${broken} 个模式未能加载，已跳过。`));
  }

  if (kiroGovernance && typeof kiroGovernance === 'object') {
    const steering = Array.isArray(kiroGovernance.steering) ? kiroGovernance.steering : [];
    const hooks = Array.isArray(kiroGovernance.hooks) ? kiroGovernance.hooks : [];
    const specs = Array.isArray(kiroGovernance.specs) ? kiroGovernance.specs : [];
    const govLines: any[] = [
      md(
        `**${ink('Kiro 独有项目治理（Specs · Steering · Hooks）')}**  ${tone('sc_purple', `● Steering ${steering.length} · Hooks ${hooks.length} · Specs ${specs.length}`)}`,
        { size: 'notation' },
      ),
    ];
    if (steering.length > 0) {
      const stList = steering
        .slice(0, 5)
        .map((s: any) => `\`${truncatePlainText(String(s.fileName ?? '').replace(/`/g, "'"), 24)}\` (${s.inclusion}${s.fileMatchPattern ? `:${plain(s.fileMatchPattern, 16)}` : ''})`)
        .join(' · ');
      govLines.push(md(muted(`**Steering 规范**：${stList}`), { size: 'notation' }));
    } else {
      govLines.push(
        md(faint('**Steering 规范**：当前工作区尚未创建 `.kiro/steering/*.md` 架构规范，可点下方按钮一键扫描生成'), {
          size: 'notation',
        }),
      );
    }
    if (hooks.length > 0) {
      const hkList = hooks
        .slice(0, 4)
        .map((h: any) => `\`${truncatePlainText(String(h.name ?? '').replace(/`/g, "'"), 20)}\` (${plain(h.event, 16)})`)
        .join(' · ');
      govLines.push(md(muted(`**Agent Hooks**：${hkList}`), { size: 'notation' }));
    }
    if (specs.length > 0) {
      const spList = specs
        .slice(0, 3)
        .map((sp: any) => {
          const stageMap: Record<string, string> = {
            requirements: '需求阶段 (requirements.md)',
            design: '设计阶段 (design.md)',
            tasks: `任务阶段 (${sp.completedTasks}/${sp.totalTasks} 已完成)`,
            completed: `全部完成 (${sp.totalTasks}/${sp.totalTasks})`,
          };
          return `• **${plain(sp.name, 24)}**：${stageMap[sp.stage] || sp.stage}`;
        })
        .join('\n');
      govLines.push(md(muted(`**Spec 规格进度**：\n${spList}`), { size: 'notation' }));
    } else {
      govLines.push(
        md(faint('**Spec 规格开发**：切换到上方「Kiro Spec 模式」发消息即可按 requirements → design → tasks 三阶段推进'), {
          size: 'notation',
        }),
      );
    }

    const govChips: any[] = [
      callbackChip(
        steering.length > 0 ? '更新 Steering 规范' : '一键生成 Steering 规范',
        withNonce({ action: ACTION_PRESET, op: PRESET_SELECT, kiroOp: 'init_steering', ...scopeOf(scope) }),
        {
          variant: 'secondary',
          hoverTip: '让 Kiro 扫描当前代码库并在 .kiro/steering/ 下生成或更新 product.md、tech.md、structure.md',
        },
      ),
    ];
    const activeSpec = specs[0];
    if (activeSpec?.actionLabel && activeSpec?.actionPrompt && scope?.conversationKey) {
      govChips.push(
        callbackChip(
          `${activeSpec.actionLabel} (${plain(activeSpec.name, 14)})`,
          withNonce({
            action: ACTION_EXECUTE_PLAN,
            ck: scope.conversationKey,
            ...(scope.sessionId ? { sid: scope.sessionId } : {}),
            sp: String(activeSpec.actionPrompt).slice(0, 180),
          }),
          {
            variant: 'primary',
            hoverTip: activeSpec.actionPrompt,
          },
        ),
      );
    }
    govLines.push(chipRow(govChips, '4px 0px 0px 0px', 'flow'));
    elements.push(panel(govLines, { border: 'sc_purple' }));
  }

  if (dshPlanMode && typeof dshPlanMode === 'object') {
    const isPlanActive = Boolean(dshPlanMode.active);
    const planChips = [
      callbackChip(
        isPlanActive ? '● 已开启 Plan 规划模式' : '开启 Plan 规划模式',
        withNonce({ action: ACTION_PRESET, op: PRESET_SELECT, dshPlan: 'on', ...scopeOf(scope) }),
        {
          variant: isPlanActive ? 'primary' : 'secondary',
          hoverTip: '让 DSH 仅探索代码并输出 .plan.md 规划方案，确认后再修改代码',
        },
      ),
      ...(isPlanActive
        ? [
            callbackChip(
              '退出 Plan 模式',
              withNonce({ action: ACTION_PRESET, op: PRESET_SELECT, dshPlan: 'off', ...scopeOf(scope) }),
              {
                variant: 'ghost',
                hoverTip: '退出只读规划模式，恢复常规执行模式',
              },
            ),
          ]
        : []),
    ];
    elements.push(
      panel(
        [
          md(
            `**${ink('DSH 规划模式（Plan Mode）')}**  ${
              isPlanActive ? tone('sc_green', '● 规划中（只读探索）') : faint('未开启')
            }`,
            { size: 'notation' },
          ),
          md(
            muted(
              isPlanActive
                ? '当前会话处于只读规划模式，将生成 `.plan.md` 发送到飞书供审阅；也可随时发送 `/plan off` 退出。'
                : '可在任意时刻切换（无需新建对话），也可直接发送 `/plan 任务描述` 发起规划。',
            ),
            { size: 'notation' },
          ),
          chipRow(planChips, '4px 0px 0px 0px', 'flow'),
        ],
        isPlanActive ? { border: 'sc_green' } : {},
      ),
    );
  }

  if (approvalMode) {
    const currentApproval = APPROVAL_MODE_ITEMS.find((item) => item.id === approvalMode) ?? APPROVAL_MODE_ITEMS[0];
    const approvalChips = APPROVAL_MODE_ITEMS.map((item) => {
      const selected = item.id === currentApproval.id;
      return callbackChip(
        selected ? `● ${item.label}` : item.label,
        withNonce({ action: ACTION_PRESET, op: PRESET_SELECT, approval: item.id, ...scopeOf(scope) }),
        {
          variant: selected ? 'primary' : 'secondary',
          hoverTip: item.desc,
        },
      );
    });
    // Codex-only row, same per-engine treatment as the DSH plan and Kiro governance rows above.
    const yoloOn = codexYolo?.active === true;
    const yoloChips = [
      callbackChip(
        yoloOn ? '● 无审查放行' : '开启无审查放行',
        withNonce({ action: ACTION_PRESET, op: PRESET_YOLO, yolo: yoloOn ? 'off' : 'on', ...scopeOf(scope) }),
        {
          variant: yoloOn ? 'primary' : 'secondary',
          hoverTip: '仅 Codex：自动放行的操作完全跳过 Guardian 自动审查（仅系统管理员可切换）',
        },
      ),
    ];
    elements.push(
      panel([
        md(`**${ink('工具审批策略')}**  ${tone('sc_green', `● 当前：${currentApproval.label}`)}`, {
          size: 'notation',
        }),
        md(muted(currentApproval.desc), { size: 'notation' }),
        chipRow(approvalChips, '4px 0px 0px 0px', 'flow'),
        ...(codexYolo
          ? [
              md(
                `**${ink('Codex·无审查放行')}**  ${
                  yoloOn ? tone('sc_green', '● 已开启') : muted('○ 已关闭')
                }`,
                { size: 'notation' },
              ),
              md(
                muted('自动放行的操作不再经过 Guardian 自动审查（YOLO）；关闭后恢复 config.toml 的审查设置。'),
                { size: 'notation' },
              ),
              chipRow(yoloChips, '4px 0px 0px 0px', 'flow'),
            ]
          : []),
      ]),
    );
  }

  // Escaped like every other markdown surface: the names come from the deployment's preset files or
  // from this channel's own dictionary, and the subtitle used to be the one string that skipped
  // `plain()`.
  const nameOf = (id) => (id ? presets.find((preset) => preset.id === id)?.name ?? id : undefined);
  const activeName = plain(nameOf(active) ?? '', 24);
  const pendingName = pending !== active ? plain(nameOf(pending) ?? '', 24) : '';
  // No bound conversation is not "当前 未知": the next one this chat opens is the question, and the
  // answer is its stored choice or the deployment's default.
  const nextName = activeName ? '' : plain(nameOf(pending ?? defaultId) ?? '', 24);
  const subtitle = activeName
    ? pendingName
      ? `当前 ${activeName} · 下次 ${pendingName}`
      : `当前 ${activeName}`
    : nextName
      ? `新对话 ${nextName}`
      : '模式';
  return themedCard({
    pill: { text: 'MODE', color: 'sc_blue' },
    pillActions: [
      menuBackChip(scope),
      callbackChip('刷新', withNonce({ action: ACTION_PRESET, op: PRESET_VIEW, ...scopeOf(scope) }), {
        variant: 'ghost',
        hoverTip: REFRESH_TIP,
      }),
      panelCloseChip(scope),
    ],
    subtitle,
    elements,
  });
}
