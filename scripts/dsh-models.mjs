#!/usr/bin/env node
/**
 * DSH multi-configuration model checks.
 *
 * The gateway boots one shared `dsh --profile acp` process, so every profile's `llm-pi-ai`
 * providers have to be merged into a single `--patch` overlay. A provider key defined in two
 * profiles with different settings is two configurations, not one: the later one is renamed
 * `<profile>__<provider>` so both stay selectable. The picker groups by configuration.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const quietLog = { info() {}, warn() {}, debug() {}, error() {} };

function writeProfile(home, name, patch) {
  const dir = join(home, '.dsh', 'profiles', name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'cordis.patch.yml'), patch);
}

function providerPatch({ provider, model, baseURL, contextWindow }) {
  return `# fixture
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      ${provider}:
        displayName: ${provider}
        apiKeyEnv: TEST_KEY
        api: openai-completions
        baseURL: ${baseURL}
        models:
          - id: ${model}
            name: ${model}
            ${contextWindow ? `contextWindow: ${contextWindow}` : ''}
- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: ${provider}
    model: ${model}
`;
}

const { scanDshModelProfiles, renderDshModelsPatch, parseDshPatchModels } = await import(
  '../dist/engines/dsh/patch.js'
);
const { resolveDshProfilePatches } = await import('../dist/engines/dsh/probe.js');

// 1. Ubuntu: only the `web` profile exists. Its models must be discovered — the old scanner read
//    `profiles/desktop` and nothing else, which is why the bot showed only the DeepSeek defaults.
{
  const home = mkdtempSync(join(tmpdir(), 'feishu-dsh-models-web-'));
  try {
    writeProfile(
      home,
      'web',
      providerPatch({
        provider: 'example-gateway',
        model: 'deepseek-v4.1-flash-1017',
        baseURL: 'https://gateway.example.com/gw/v1',
        contextWindow: 1_000_000,
      }),
    );
    const env = { ...process.env, HOME: home, USERPROFILE: home };
    const sources = resolveDshProfilePatches(env);
    assert.deepEqual(sources.map((source) => source.id), ['web'], 'only the existing profile is scanned');

    const models = parseDshPatchModels(env);
    const web = models.find((model) => model.provider === 'example-gateway');
    assert.ok(web, 'models configured in the web profile are discovered');
    assert.equal(web.profileId, 'web');
    assert.equal(web.profileName, 'Web');
    assert.equal(web.contextWindow, 1_000_000);

    const scan = scanDshModelProfiles(env);
    assert.equal(scan.profiles.length, 1);
    assert.equal(scan.profiles[0].id, 'web');
    assert.deepEqual(scan.profiles[0].defaultModel, {
      provider: 'example-gateway',
      model: 'deepseek-v4.1-flash-1017',
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

// 2. The same provider key in two profiles with different settings is two configurations. The DSH
//    loader replaces `config` wholesale, so the second one has to be renamed or it would silently
//    overwrite the first.
{
  const home = mkdtempSync(join(tmpdir(), 'feishu-dsh-models-merge-'));
  try {
    writeProfile(
      home,
      'desktop',
      providerPatch({
        provider: 'example-gateway',
        model: 'deepseek-desktop',
        baseURL: 'https://desktop.example/v1',
      }),
    );
    writeProfile(
      home,
      'web',
      providerPatch({
        provider: 'example-gateway',
        model: 'deepseek-web',
        baseURL: 'https://web.example/v1',
      }),
    );
    const env = { ...process.env, HOME: home, USERPROFILE: home };
    const scan = scanDshModelProfiles(env);

    assert.deepEqual(
      scan.providers.map((provider) => provider.key),
      ['example-gateway', 'web__example-gateway'],
      'a different provider with the same key is renamed after its profile',
    );
    const desktop = scan.profiles.find((profile) => profile.id === 'desktop');
    const web = scan.profiles.find((profile) => profile.id === 'web');
    assert.equal(desktop.models[0].provider, 'example-gateway');
    assert.equal(web.models[0].provider, 'web__example-gateway');
    assert.equal(web.models[0].profileId, 'web');

    const overlay = renderDshModelsPatch(scan.providers);
    assert.ok(overlay.includes('- id: llm-pi-ai'));
    assert.ok(overlay.includes('\n      example-gateway:\n'), 'provider keys are emitted at the loader indent');
    assert.ok(overlay.includes('\n      web__example-gateway:\n'));
    assert.ok(overlay.includes('baseURL: https://desktop.example/v1'));
    assert.ok(overlay.includes('baseURL: https://web.example/v1'));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

// 3. Two identical provider blocks are one provider, not a renamed duplicate.
{
  const home = mkdtempSync(join(tmpdir(), 'feishu-dsh-models-identical-'));
  try {
    const patch = providerPatch({
      provider: 'shared',
      model: 'shared-model',
      baseURL: 'https://shared.example/v1',
    });
    writeProfile(home, 'desktop', patch);
    writeProfile(home, 'web', patch);
    const env = { ...process.env, HOME: home, USERPROFILE: home };
    const scan = scanDshModelProfiles(env);
    assert.deepEqual(scan.providers.map((provider) => provider.key), ['shared']);
    assert.deepEqual(
      scan.profiles.map((profile) => profile.id),
      ['desktop', 'web'],
      'both configurations keep their own tab',
    );
    assert.deepEqual(
      scan.profiles.map((profile) => profile.models[0]?.provider),
      ['shared', 'shared'],
      'an identical block is shared rather than renamed',
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

// 4. The engine remembers an explicit pick and groups the picker by configuration.
{
  const home = mkdtempSync(join(tmpdir(), 'feishu-dsh-models-engine-'));
  try {
    writeProfile(
      home,
      'desktop',
      providerPatch({
        provider: 'desktop-gw',
        model: 'desktop-model',
        baseURL: 'https://desktop.example/v1',
      }),
    );
    writeProfile(
      home,
      'web',
      providerPatch({ provider: 'web-gw', model: 'web-model', baseURL: 'https://web.example/v1' }),
    );
    const { DshEngine } = await import('../dist/engines/dsh/index.js');
    const env = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      FEISHU_CHANNEL_DIR: home,
      DSH_DISABLE_DESKTOP_BRIDGE: '1',
    };
    const makeEngine = () =>
      new DshEngine({
        log: quietLog,
        env,
        getConfig: () => ({ defaultWorkspace: home, approvalMode: 'auto' }),
        emitStream() {},
        emitSessionEvent() {},
      });

    const engine = makeEngine();
    engine._cachedDefaultModel = undefined;
    const first = engine.defaultModel();
    assert.deepEqual(
      { provider: first.provider, model: first.model },
      { provider: 'desktop-gw', model: 'desktop-model' },
      'without a pick the desktop profile default stays the default',
    );

    engine.rememberPreferredSelection({
      provider: 'web-gw',
      model: 'web-model',
      reasoningEffort: 'high',
    });
    engine._cachedDefaultModel = undefined;
    const preferred = engine.defaultModel();
    assert.equal(preferred.provider, 'web-gw');
    assert.equal(preferred.model, 'web-model');

    await engine.persist();
    const reloaded = makeEngine();
    await reloaded.ensureLoaded();
    reloaded._cachedDefaultModel = undefined;
    const afterRestart = reloaded.defaultModel();
    assert.equal(afterRestart.provider, 'web-gw', 'the pick survives a restart');
    assert.equal(afterRestart.model, 'web-model');

    const catalog = await reloaded.fetchModelCatalog();
    assert.deepEqual(
      catalog.groups.map((group) => group.id),
      ['desktop', 'web'],
      'the picker has one tab per configuration',
    );
    assert.deepEqual(
      catalog.groups.map((group) => group.name),
      ['桌面端', 'Web'],
    );
    assert.equal(catalog.default.provider, 'web');
    assert.equal(catalog.default.model, 'web-model');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

// 5. A new Claude conversation starts on the remembered configuration instead of settings.json.
{
  const home = mkdtempSync(join(tmpdir(), 'feishu-claude-preference-'));
  try {
    const { ClaudeEngine } = await import('../dist/engines/claude/index.js');
    const env = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      CLAUDE_CONFIG_DIR: join(home, '.claude'),
      FEISHU_CHANNEL_DIR: home,
    };
    const makeEngine = () =>
      new ClaudeEngine({
        log: quietLog,
        env,
        getConfig: () => ({ defaultWorkspace: home }),
        emitStream() {},
        emitSessionEvent() {},
      });

    const engine = makeEngine();
    engine.rememberPreferredSelection({
      profileId: 'example',
      provider: 'example',
      model: 'claude-opus-5-5',
      reasoningEffort: 'high',
      contextOption: '1m',
    });
    const selection = engine.defaultModelSelection();
    assert.equal(selection.provider, 'example');
    assert.equal(selection.model, 'claude-opus-5-5');
    assert.equal(selection.reasoningEffort, 'high');

    const fields = engine.createFields({});
    assert.equal(fields.model, 'claude-opus-5-5', 'a new session is seeded with the pick');
    assert.equal(fields.claudeProfile, 'example');
    assert.equal(fields.pendingModel, 'claude-opus-5-5');
    assert.ok(fields._feishuModelSelectedAt, 'the seeded choice is not re-resolved to the default');

    await engine.persist();
    const reloaded = makeEngine();
    await reloaded.ensureLoaded();
    assert.equal(reloaded.preferredSelection?.model, 'claude-opus-5-5');
    assert.equal(reloaded.defaultModelSelection().provider, 'example');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

console.log('dsh-models: ok');
