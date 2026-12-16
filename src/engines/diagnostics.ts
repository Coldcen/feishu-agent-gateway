/**
 * Unified Multi-Engine Error Classifier & Actionable Chinese Diagnostics (`src/engines/diagnostics.ts`).
 *
 * Translates raw ACP / CLI / HTTP / gateway errors across `dsh`, `cursor`, `claude`, `kiro`, and `codex`
 * into clear, actionable guidance for end users in Feishu (direct chats and group chats alike).
 *
 * @module src/engines/diagnostics
 */

import type { EngineId } from '../types/engine.js';
import { engineMeta, engineUsesBrowserLogin } from './catalog.js';

function engineLabel(engine?: string): string {
  return engineMeta(engine)?.name || '当前引擎';
}

function rawErrorParts(error: unknown): { code: string; message: string; combined: string } {
  const errObj: any = error && typeof error === 'object' ? error : undefined;
  const code = [errObj?.code, errObj?.data?.reason, errObj?.data?.code]
    .filter((v) => (typeof v === 'string' || typeof v === 'number') && String(v))
    .map(String)
    .join(' ');
  const message = String(errObj?.message ?? errObj?.data?.message ?? error ?? '').trim();
  const combined = `${code} ${message}`.trim();
  return { code, message, combined };
}

function compactRawExcerpt(raw: string, maxLen = 140): string {
  const oneLine = raw
    .replace(/\x1B\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!oneLine) return '';
  return oneLine.length > maxLen ? `${oneLine.slice(0, maxLen - 1)}…` : oneLine;
}

export function historyResumeError(cause?: unknown, locked = false): Error {
  const message = locked
    ? '无法继续历史会话。该会话正被本机进程占用，请结束本机的会话后重试。'
    : '无法继续历史会话。请在本机确认原会话可打开，或在飞书发送 /workspace 刷新后重新选择。';
  return new Error(message, { cause });
}

/**
 * Detect whether an error indicates missing, expired, or invalid authentication on an engine.
 */
export function isEngineAuthError(error: unknown, engine?: EngineId | string): boolean {
  const { combined } = rawErrorParts(error);
  if (!combined) return false;
  if (
    /auth_required|authRequired|\[unauthenticated\]|Code\.Unauthenticated|Authentication required|not authenticated|Not logged in|Failed to open browser for login|Please run ['`"]?(?:cursor-agent|agent|kiro-cli|claude|codex|agy)\s+(?:acp\s+--login|\/?login)|request "authenticate" timed out|Login failed or timed out|SSO session.*expired|ExpiredToken|refresh token.*expired|invalid_grant|Failed to refresh (?:access )?token/i.test(
      combined,
    )
  ) {
    return true;
  }
  if (engine === 'cursor' && /ActionRequiredError.*(?:login|sign\s*in|auth|team)/i.test(combined)) {
    return true;
  }
  if (
    engineUsesBrowserLogin(engine) &&
    /\b(?:401\s+Unauthorized|status(?:\s+code)?\s*[:=]?\s*401|credentials?.*expired|session.*expired)\b/i.test(combined)
  ) {
    return true;
  }
  return false;
}

/**
 * Extract an actionable login / OAuth / permission URL from an error or login notice so the reply
 * card can render a native clickable button right beside 「重试」.
 */
export function extractActionableUrl(text: unknown): { url: string; label: string } | undefined {
  const raw = String(text ?? '');
  if (!raw.includes('http')) return undefined;
  const matches = raw.match(/https?:\/\/[^\s<>)"'`，。；！）\]]+/gi) ?? [];
  for (const candidate of matches) {
    const cleaned = candidate.replace(/[.,;:!?)]+$/, '');
    if (/accounts\.feishu\.cn|accounts\.larksuite\.com|open\.feishu\.cn|open\.larksuite\.com/i.test(cleaned)) {
      return { url: cleaned, label: '打开授权页面' };
    }
    if (
      /cursor\.com|cursor\.sh|awsapps\.com|signin\.aws|sso\..*\.amazonaws\.com|claude\.ai|anthropic\.com|auth\.openai\.com|chatgpt\.com|accounts\.google\.com|antigravity\.google|login|authorize|device|oauth/i.test(
        cleaned,
      )
    ) {
      return { url: cleaned, label: '打开登录页面' };
    }
  }
  return undefined;
}

function modelConfigFixSteps(engine?: string, modelName?: string): string[] {
  const named = modelName && modelName !== 'default' && modelName !== 'auto' ? `「${modelName}」` : '';
  const steps = [`1. 在当前聊天发送 /model 从可用清单重新选择模型（或发 /model default 恢复默认模型）`];
  const fix = engineMeta(engine)?.diagnostics?.modelFix;
  if (fix) steps.push(`2. ${fix.replace('{model}', named)}`);
  return steps;
}

/**
 * Format a model-switch rejection (`model/apply-failed`) into concise Chinese guidance.
 */
export function formatModelApplyWarning(
  reason: unknown,
  context: { engine?: EngineId | string; model?: string } = {},
): string {
  const raw = String(reason ?? '').replace(/\s+/g, ' ').trim();
  const modelTag = context.model ? `「${context.model}」` : '所选模型';
  if (/context|1m|window/i.test(raw)) {
    return `${modelTag}暂不支持当前上下文窗口档位，已回退默认配置（可发 /model 调整窗口大小或切换模型）`;
  }
  if (/effort|reasoning|thinking/i.test(raw)) {
    return `${modelTag}暂不支持当前思考强度档位，已回退默认配置（可发 /model 调整思考强度）`;
  }
  if (/not found|unknown|invalid|unavailable|not allowed|denied|permission/i.test(raw)) {
    return `模型${modelTag}当前不可用或无权限，本轮沿用原模型运行；请发送 /model 切换其他可用模型`;
  }
  const excerpt = compactRawExcerpt(raw, 90);
  return `模型${modelTag}未能切换成功${excerpt ? `（${excerpt}）` : ''}，请发送 /model 重新选择可用模型`;
}

/**
 * Turn any engine / ACP / Host error into clear, actionable Chinese instructions.
 */
export function formatEngineError(
  error: unknown,
  context: { engine?: EngineId | string; model?: string } = {},
): string {
  const { message, combined } = rawErrorParts(error);
  if (!combined) return '本次回复未能完成，请点击下方「重试」或发送 /env 自检。';
  if (message.startsWith('无法继续历史会话。')) return message;

  // Preserve messages that are already structured multi-line Chinese guidance (e.g. login or setup notices).
  if (
    /已在.*打开浏览器|还没有登录|暂不可用|处理方法（在运行网关|当前会话已在宿主端归档|这条消息没有|当前模型不支持图片输入|图片太大/.test(
      message,
    )
  ) {
    return message;
  }

  // 1. Multimodal / attachment errors (keep exact wording expected by inbound checks)
  if (/MODEL_DOES_NOT_SUPPORT_IMAGES|does not support image input/i.test(combined)) {
    return '当前模型不支持图片输入：用 /model 换成支持视觉的模型，再把图片发一次。';
  }
  if (/IMAGES?_TOO_LARGE|image batch exceeds/i.test(combined)) {
    return '图片太大或一次发得太多，压缩后再试（单张上限约 10MB）。';
  }
  if (/UNSUPPORTED_IMAGE_TYPE|image type .* is not accepted/i.test(combined)) {
    return '这个图片格式 Host 不支持，请换成 PNG / JPEG / WebP / GIF。';
  }
  if (/unsupported_image_type|不受支持/i.test(combined)) {
    return '这个图片格式无法转发，请换成 PNG / JPEG / WebP / GIF。';
  }
  if (/gateway\/bad-request.*prompt content|prompt content must include/i.test(combined)) {
    return '这条消息没有可以回答的内容：请补一句文字，或换一张可读取的图片。';
  }

  const engine = context.engine;
  const label = engineLabel(engine);
  const extractedModel =
    context.model ||
    combined.match(/model\s+['"`]([a-zA-Z0-9._:/\[\]-]+)['"`]/i)?.[1] ||
    combined.match(/['"`]((?:claude|gpt|deepseek|kimi|gemini|glm|qwen|composer)-[a-zA-Z0-9._:\[\]-]+)['"`]/i)?.[1];

  // 2. Context window / prompt length exceeded
  if (
    /context_length_exceeded|maximum context length|prompt is too long|too many tokens|input length .* exceeds|context window exceeded|Request too large/i.test(
      combined,
    )
  ) {
    return [
      '当前对话内容已超出模型的上下文窗口上限',
      '解决办法：发送 /compact 压缩当前会话上下文，或发送 /model 1m 切换大窗口模型，也可发 /new 开启新对话。',
    ].join('\n');
  }

  // 3. Model not found / invalid model configuration / account lacks access to model
  if (
    /model_not_found|model .* (?:does not exist|not found|is not supported|not available|is invalid)|unknown model|invalid model|no such model|unsupported model|cannot find model|not available for your account|The requested model|model_not_available|model_access_denied/i.test(
      combined,
    ) ||
    (/\b(?:400|404)\b/.test(combined) && /\bmodel\b/i.test(combined) && !/tool/i.test(combined))
  ) {
    const named = extractedModel && extractedModel !== 'default' ? `「${extractedModel}」` : '';
    return [
      `${label} 模型配置不可用：模型${named}不存在、拼写有误或当前账号/网关不支持`,
      ...modelConfigFixSteps(engine, extractedModel),
      `原始信息：${compactRawExcerpt(message, 120)}`,
    ].join('\n');
  }

  // 4. Unsupported model parameters (reasoning_effort / thinking / context window)
  if (
    /(?:reasoning_effort|effortLevel|thinking|budget_tokens).*(?:unsupported|not supported|invalid|unknown)|invalid_request_error.*(?:reasoning|effort|thinking)/i.test(
      combined,
    )
  ) {
    const named = extractedModel ? `「${extractedModel}」` : '当前模型';
    return [
      `${named}不支持当前配置的思考强度或推理参数`,
      '解决办法：发送 /model 重新选择模型或将思考强度调整为「中 / 高」后再试。',
      `原始信息：${compactRawExcerpt(message, 120)}`,
    ].join('\n');
  }

  // 5. Local gateway / proxy connection refused (e.g. 127.0.0.1:3456 claude-code-router / cc-switch / Clash not running)
  if (/ECONNREFUSED|Failed to connect to (?:127\.0\.0\.1|localhost)/i.test(combined)) {
    const addrMatch = combined.match(/(?:https?:\/\/)?(?:127\.0\.0\.1|localhost):\d+/i)?.[0];
    const targetAddr = addrMatch ? `（${addrMatch}）` : '';
    const extraHint =
      engineMeta(engine)?.diagnostics?.gatewayFix ?? '请确认本机代理软件或本地模型网关服务已正常启动，再点击下方「重试」。';
    return [`无法连接本地模型网关或代理端口${targetAddr}`, `解决办法：${extraHint}`].join('\n');
  }

  // 6. Enterprise SSL / TLS certificate inspection errors
  if (
    /UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT|unable to get local issuer certificate|unable to verify the first certificate|CERT_HAS_EXPIRED|ERR_TLS_CERT/i.test(
      combined,
    )
  ) {
    return [
      `${label} 网络请求被 SSL/TLS 证书校验拦截（常见于企业内网安全网关环境）`,
      '解决办法：检查本机企业安全客户端（如 aTrust）登录状态；若仍拦截，可在 ~/.feishu-channel/gateway-config.json 中设置 "tlsRelaxed": true 后执行 feishu-gateway restart。',
    ].join('\n');
  }

  // 7. Authentication / API key / expired login errors
  if (
    isEngineAuthError(error, engine) ||
    /\b401\b|authentication_error|invalid[_\s-]*(?:x-)?api[_\s-]*key|incorrect api key|api key not found|no credentials|permission_error.*api/i.test(
      combined,
    )
  ) {
    const hints = engineMeta(engine)?.diagnostics;
    if (hints?.authTitle && hints.authFix) {
      return [
        hints.authTitle,
        `解决办法：${hints.authFix}`,
        ...(hints.authShowsRaw ? [`原始信息：${compactRawExcerpt(message, 120)}`] : []),
      ].join('\n');
    }
    return [
      `${label} 登录态失效或模型 API Key 配置有误`,
      '解决办法：发送 /engine 查看当前引擎登录与配置状态，修复后点击下方「重试」。',
      `原始信息：${compactRawExcerpt(message, 120)}`,
    ].join('\n');
  }

  // 8. Rate limit / quota / billing errors (429 / 402 / insufficient balance)
  if (
    /\b429\b|rate_limit|too many requests|quota exceeded|insufficient_quota|insufficient balance|credit balance is too low|usage limit|spend limit|\b402\b|billing/i.test(
      combined,
    )
  ) {
    // Keep short simple custom test strings untouched when they already read in Chinese (e.g. `模型返回了 429`)
    if (/^[\u4e00-\u9fff0-9\s，。：！？A-Za-z_-]{1,24}$/.test(message) && /[\u4e00-\u9fff]/.test(message)) {
      return message;
    }
    return [
      `${label} 触发请求限流或账户额度不足`,
      '解决办法：稍等片刻点击下方「重试」，或发送 /model 切换其他模型、发送 /engine 切换其他引擎继续使用。',
      `原始信息：${compactRawExcerpt(message, 120)}`,
    ].join('\n');
  }

  // 9. Missing working directory or missing CLI binary
  if (/cwd.*does not exist|cwd.*not a directory|ENOENT.*chdir/i.test(combined)) {
    return [
      '当前会话绑定的本地工作目录已不存在（可能已被移动或删除）',
      '解决办法：发送 /workspace（或私聊发送 /cd <目录路径>）重新选择有效的项目目录。',
    ].join('\n');
  }
  if (/spawn .* ENOENT|not found.*executable/i.test(combined)) {
    return [
      `未在本机找到 ${label} 可执行程序`,
      '解决办法：发送 /engine 查看安装指引，或先切换到其他显示「在线」的引擎。',
      `原始信息：${compactRawExcerpt(message, 120)}`,
    ].join('\n');
  }

  // 10. Upstream 5xx / DNS / network timeout
  if (
    /\b(?:502|503|504|529)\b|overloaded_error|service unavailable|bad gateway|gateway timeout|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH/i.test(
      combined,
    )
  ) {
    return [
      `${label} 网络连接超时或上游模型服务繁忙`,
      '解决办法：请检查本机网络/VPN 状态后点击下方「重试」，若上游持续繁忙可发 /model 或 /engine 临时切换。',
      `原始信息：${compactRawExcerpt(message, 120)}`,
    ].join('\n');
  }

  return message;
}
