/**
 * Stable project avatars for session groups.
 *
 * A project avatar is generated once from workspace metadata and then stays put. Session, model, and
 * engine changes never touch it. New groups in the same tenant and workspace reuse the newest uploaded
 * image key, while `/avatar` may explicitly regenerate the identity.
 *
 * @module src/channels/feishu/bridge/groups/avatar
 */

import { createHash } from 'node:crypto';
import { basename } from 'node:path';

import {
  avatarPrompt,
  generateAvatar,
  readProjectProfile,
  resolveAvatarGatewayApiKey,
} from '../../../../shared/avatar-image.js';
import { normalizeFsPath } from '../../../../gateway/directory-browser.js';

const AVATAR_PROMPT_VERSION = 'project-v4';

function cleanLine(value: unknown, max = 200): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function projectContext(manager: any, input: any = {}) {
  const workspaceId = cleanLine(input.workspaceId, 120);
  const registered = workspaceId ? manager.ctx?.get?.('workspaceRegistry')?.get?.(workspaceId) : undefined;
  const workspacePath = cleanLine(input.workspacePath ?? registered?.path, 1_000);
  const workspaceTitle = cleanLine(input.workspaceTitle ?? registered?.title, 120);
  const sessionId = cleanLine(input.sessionId, 120);
  const identity = workspaceId
    ? `workspace-id:${workspaceId}`
    : workspacePath
      ? `workspace-path:${normalizeFsPath(workspacePath) || workspacePath}`
      : `session:${sessionId || 'unknown'}`;
  const tenant = `${manager.config?.domain || 'feishu'}:${manager.config?.appId || 'unconfigured'}`;
  const stylePrompt = cleanLine(
    Object.prototype.hasOwnProperty.call(input, 'stylePrompt') ? input.stylePrompt : manager.config?.avatarPrompt,
    1_500,
  );
  const styleMark = stylePrompt
    ? createHash('sha256').update(stylePrompt).digest('hex').slice(0, 12)
    : 'default';
  const digest = createHash('sha256').update(`${tenant}\0${identity}`).digest('hex').slice(0, 24);
  return {
    projectKey: `${AVATAR_PROMPT_VERSION}:${styleMark}:${digest}`,
    projectName: workspaceTitle || (workspacePath ? basename(workspacePath) : '') || '当前项目',
    workspaceId: workspaceId || registered?.id,
    workspacePath: workspacePath || registered?.path,
    workspaceTitle: workspaceTitle || registered?.title,
    sessionId,
    stylePrompt,
  };
}

function cachedAsset(manager: any, projectKey: string) {
  return Object.values((manager.state.allGroups?.() ?? {}) as Record<string, any>)
    .filter((record: any) => record?.avatarProjectKey === projectKey && record?.avatarImageKey)
    .sort((left: any, right: any) => (right.avatarGeneratedAt ?? 0) - (left.avatarGeneratedAt ?? 0))[0] as any;
}

async function generateAsset(manager: any, context: any, options: any) {
  const profile = await (manager.avatarProfiler ?? readProjectProfile)(context.workspacePath, {
    title: context.workspaceTitle,
    // Automatic creation sends only manifest metadata and top-level layout. A manual `/avatar` is an
    // explicit request and may use the README excerpt for a more specific result.
    includeReadme: options.richProfile === true,
  });
  const bytes = await (manager.avatarGenerator ?? generateAvatar)({
    baseUrl: options.baseUrl,
    apiKey: options.apiKey,
    model: options.model,
    prompt: avatarPrompt(profile, { customHint: options.customHint, stylePrompt: context.stylePrompt }),
  });
  const imageKey = await manager.openApi.uploadAvatar(bytes);
  return {
    bytes,
    imageKey,
    generatedAt: manager.now(),
    profile,
    reused: false,
  };
}

async function assetFor(manager: any, chatId: string, context: any, options: any) {
  if (options.force !== true) {
    const cached = cachedAsset(manager, context.projectKey);
    if (cached) {
      return {
        imageKey: cached.avatarImageKey,
        generatedAt: cached.avatarGeneratedAt,
        profile: { name: context.projectName },
        reused: true,
      };
    }
  }

  const jobKey = options.force === true ? `${context.projectKey}:force:${chatId}` : context.projectKey;
  const existing = manager.avatarAssetJobs.get(jobKey);
  if (existing) return existing;
  const promise = generateAsset(manager, context, options);
  manager.avatarAssetJobs.set(jobKey, promise);
  void promise.then(
    () => {
      if (manager.avatarAssetJobs.get(jobKey) === promise) manager.avatarAssetJobs.delete(jobKey);
    },
    () => {
      if (manager.avatarAssetJobs.get(jobKey) === promise) manager.avatarAssetJobs.delete(jobKey);
    },
  );
  return promise;
}

async function applyProjectAvatar(manager: any, chatId: string, context: any, options: any) {
  await manager.state.markGroup(chatId, {
    avatarProjectKey: context.projectKey,
    avatarPromptVersion: AVATAR_PROMPT_VERSION,
  });

  const before = manager.state.groupFor(chatId);
  if (
    options.force !== true &&
    before?.avatarProjectKey === context.projectKey &&
    before?.avatarImageKey &&
    before?.avatarAppliedAt
  ) {
    return {
      status: 'unchanged',
      projectKey: context.projectKey,
      projectName: context.projectName,
      imageKey: before.avatarImageKey,
      reused: true,
    };
  }

  const asset = await assetFor(manager, chatId, context, options);
  // A rebind may have started a different project job while this paid request was running. Check
  // before persisting anything: writing the old key back here would defeat the stale-job guard.
  const afterAsset = manager.state.groupFor(chatId);
  if (!afterAsset || afterAsset.detachedAt || afterAsset.avatarProjectKey !== context.projectKey) {
    manager.trail?.recordAlways?.('avatar.project-stale', { chatId, projectKey: context.projectKey });
    return {
      status: 'stale',
      projectKey: context.projectKey,
      projectName: context.projectName,
      imageKey: asset.imageKey,
      reused: asset.reused,
    };
  }

  // Persist the expensive result before the visible PUT. A transient Feishu failure can then retry the
  // existing image key instead of paying for another generation.
  await manager.state.markGroup(chatId, {
    avatarImageKey: asset.imageKey,
    avatarPromptVersion: AVATAR_PROMPT_VERSION,
    avatarGeneratedAt: asset.generatedAt ?? manager.now(),
  });

  const current = manager.state.groupFor(chatId);
  if (!current || current.detachedAt || current.avatarProjectKey !== context.projectKey) {
    manager.trail?.recordAlways?.('avatar.project-stale', { chatId, projectKey: context.projectKey });
    return {
      status: 'stale',
      projectKey: context.projectKey,
      projectName: context.projectName,
      imageKey: asset.imageKey,
      reused: asset.reused,
    };
  }

  await manager.openApi.updateChat(chatId, { avatar: asset.imageKey });
  await manager.state.markGroup(chatId, { avatarAppliedAt: manager.now() });
  manager.trail?.recordAlways?.('avatar.project-applied', {
    chatId,
    sessionId: context.sessionId || null,
    projectKey: context.projectKey,
    reused: asset.reused,
  });
  return {
    status: asset.reused ? 'reused' : 'generated',
    projectKey: context.projectKey,
    projectName: asset.profile?.name || context.projectName,
    imageKey: asset.imageKey,
    bytes: asset.bytes,
    reused: asset.reused,
  };
}

export const avatarHandlers = {
  /**
   * Start applying a stable project avatar without making group creation wait for image generation.
   *
   * The returned promise is shared by duplicate requests for the same chat and project. Callers decide
   * whether completion deserves a user-facing card; automatic creation stays quiet on both success and
   * failure, while `/avatar` reports its explicit request.
   */
  startProjectAvatar(this: any, chatId: string, input: any = {}) {
    const context = projectContext(this, input);
    const automatic = input.automatic === true;
    if (automatic && this.config?.autoProjectAvatar !== true) {
      return { started: false, skipped: 'disabled', projectName: context.projectName };
    }
    const record = this.state.groupFor?.(chatId);
    // The automatic avatar is decoration for groups this channel made. A group someone brought the bot
    // into keeps the avatar its members chose; `/avatar` (an explicit request) still works there.
    if (automatic && record && record.createdByBot !== true) {
      return { started: false, skipped: 'user-group', projectName: context.projectName };
    }
    if (!record || record.detachedAt || record.archivedAt) {
      return { started: false, skipped: 'inactive-group', projectName: context.projectName };
    }
    if (!this.openApi?.uploadAvatar || !this.openApi?.updateChat) {
      return { started: false, unavailable: '当前部署没有可用的飞书头像上传能力。', projectName: context.projectName };
    }

    const baseUrl = cleanLine(this.config?.avatarImageBaseUrl, 1_000);
    const apiKey = resolveAvatarGatewayApiKey(this.config?.avatarImageApiKey, baseUrl);
    if (!baseUrl || !apiKey) {
      return {
        started: false,
        unavailable: '未配置生图接口。请填写 avatarImageApiKey，或设置 AVATAR_IMAGE_API_KEY。',
        projectName: context.projectName,
      };
    }

    const pending = this.avatarJobs.get(chatId);
    if (pending?.projectKey === context.projectKey) {
      return {
        started: false,
        pending: true,
        projectKey: context.projectKey,
        projectName: context.projectName,
        promise: pending.promise,
      };
    }

    const options = {
      baseUrl,
      apiKey,
      model: this.config?.avatarImageModel,
      customHint: cleanLine(input.customHint, 240),
      force: input.force === true,
      richProfile: input.richProfile === true,
    };
    const promise = applyProjectAvatar(this, chatId, context, options).catch((error) => {
      const why = String(error?.message ?? error);
      this.trail?.recordFailure?.('avatar.project-failed', {
        chatId,
        sessionId: context.sessionId || null,
        projectKey: context.projectKey,
        error: why,
      });
      this.log.warn('could not generate or apply the project avatar', { chatId, error: why });
      throw error;
    });
    const entry = { projectKey: context.projectKey, promise };
    this.avatarJobs.set(chatId, entry);
    void promise.then(
      () => {
        if (this.avatarJobs.get(chatId) === entry) this.avatarJobs.delete(chatId);
      },
      () => {
        if (this.avatarJobs.get(chatId) === entry) this.avatarJobs.delete(chatId);
      },
    );
    return {
      started: true,
      projectKey: context.projectKey,
      projectName: context.projectName,
      promise,
    };
  },
};
