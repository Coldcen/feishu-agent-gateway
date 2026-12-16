/**
 * Which vendor a model belongs to.
 *
 * The runtime gets this from its own catalog, which carries a `vendor` field because it also decides
 * which upstream to call. DSH's catalog has no such field, and deliberately so: a provider here is an
 * arbitrary OpenAI-compatible endpoint, and one gateway routinely serves several vendors' models —
 * a single gateway can carry Claude, GPT, Kimi, Qwen, Gemini and GLM side by side.
 *
 * So the vendor is read from the model id, which is where the information actually is. The provider
 * name is only a fallback, for a model whose id says nothing.
 *
 * @module src/channels/feishu/cards/design/vendor
 */

/**
 * Vendor families, each with the substrings that identify it.
 *
 * Order matters: the first family whose pattern matches wins, so the more specific names come first.
 * Patterns are matched against `id` and `name`, lowercased.
 */
const FAMILIES: any[] = [
  { vendor: 'anthropic', test: /(^|[^a-z])(claude|anthropic|opus|sonnet|haiku|fable)/ },
  { vendor: 'openai', test: /(^|[^a-z])(gpt|openai|o[1-9](-|$)|davinci|codex)/ },
  { vendor: 'google', test: /(^|[^a-z])(gemini|google|palm|gemma|antigravity)/ },
  { vendor: 'deepseek', test: /(^|[^a-z])(deepseek|ds-?(v|r)\d)/ },
  { vendor: 'qwen', test: /(^|[^a-z])(qwen|tongyi|qwq)/ },
  { vendor: 'moonshot', test: /(^|[^a-z])(kimi|moonshot)/ },
  { vendor: 'zhipu', test: /(^|[^a-z])(glm|zhipu|chatglm)/ },
  { vendor: 'xai', test: /(^|[^a-z])(grok|xai)/ },
  { vendor: 'mistral', test: /(^|[^a-z])(mistral|mixtral|codestral|magistral)/ },
  { vendor: 'meta', test: /(^|[^a-z])(llama|meta-)/ },
  { vendor: 'minimax', test: /(^|[^a-z])(minimax|abab)/ },
  { vendor: 'doubao', test: /(^|[^a-z])(doubao|seed-?\d|volc)/ },
  { vendor: 'kiro', test: /(^|[^a-z])(kiro|aws-kiro|nova)/ },
  { vendor: 'cursor', test: /(^|[^a-z])(cursor|composer|auto|muse)/ },
  { vendor: 'dsh', test: /(^|[^a-z])dsh($|[^a-z])/ },
];

/**
 * Qoder lists third-party models under code ids (`qmodel_latest` = Qwen4-Max, `kmodel` = Kimi,
 * `gmodel` = GLM, `dmodel` = DeepSeek, `mmodel` = MiniMax; an `f` marks the Flash variant). A session's
 * selection carries only that id, so the id alone must name the vendor. Qoder's own tiers (`auto`,
 * `ultimate`, `efficient`, `smodel`, …) and anything unrecognised get the Qoder logo.
 */
const QODER_CODE_IDS: Array<[RegExp, string]> = [
  [/^qf?model/, 'qwen'],
  [/^kf?model/, 'moonshot'],
  [/^gf?model/, 'zhipu'],
  [/^df?model/, 'deepseek'],
  [/^mf?model/, 'minimax'],
];

function qoderVendorOf(modelId: string): string {
  for (const [pattern, vendor] of QODER_CODE_IDS) if (pattern.test(modelId)) return vendor;
  // A plainly named model (custom provider) still gets its vendor; `auto` must not become Cursor's.
  for (const family of FAMILIES) {
    if (family.vendor === 'cursor' || family.vendor === 'dsh') continue;
    if (family.test.test(modelId)) return family.vendor;
  }
  return 'qoder';
}

/**
 * The vendor for one model, or `other`.
 *
 * @param {string} [modelId]
 * @param {string} [providerName] Used only when the id says nothing.
 * @returns {string} One of the badge keys, always — `other` when nothing matches.
 */
export function vendorOf(modelId, providerName) {
  const m = String(modelId ?? '').toLowerCase();
  const p = String(providerName ?? '').toLowerCase();
  if ((m === 'auto' || m.startsWith('auto-')) && p === 'kiro') return 'kiro';
  if (p === 'qoder') return qoderVendorOf(m);
  const haystacks: any[] = [m, p];
  for (const stack of haystacks) {
    if (!stack) continue;
    for (const family of FAMILIES) {
      if (family.test.test(stack)) return family.vendor;
    }
  }
  return 'other';
}
