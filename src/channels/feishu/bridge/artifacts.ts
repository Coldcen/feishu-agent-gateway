/**
 * Outbound artifacts: a file from the workspace, sent into the chat as a real attachment.
 *
 * **Why this exists.** Everything this channel could say had to fit in a message: a card (bounded by
 * Feishu at ~30 KB) or plain markdown. So a spreadsheet, a chart, a screenshot, a build log or a
 * 40 KB answer could only be *described*, never delivered — the reader was told to go and look at the
 * machine. A file is one upload and one message, and it is the same two calls for every kind of
 * artifact.
 *
 * ## The three rules
 *
 *  - **Nothing outside the conversation's own directory, unless the path is explicit.** A path arrives
 *    from a chat message or from the model, and this process runs with the user's privileges: the
 *    input is resolved against the session's working directory, `realpath`ed (so a symlink cannot walk
 *    out), and refused unless it is a regular file inside that directory. Callers that deliver what the
 *    turn itself produced (`![](path)` in the answer, the reply card's file chips) pass
 *    `allowAbsolute`, which also accepts an explicit absolute or `~/` path.
 *  - **The provider's limits are checked here, not discovered there.** Images have their own endpoint
 *    and a 10 MB cap; everything else goes through the file endpoint at 30 MB. A local refusal names
 *    the size that was too big instead of relaying `im/v1/files`'s complaint.
 *  - **An upload is cached per file version.** Uploading a 5 MB PDF twice costs two uploads and two
 *    minutes; the key only changes when the bytes do, which the size and mtime capture.
 *
 * @module src/channels/feishu/bridge/artifacts
 */

import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, extname, isAbsolute, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The image extensions Feishu accepts on `im/v1/images`. */
const IMAGE_EXTENSIONS = new Set<any>(['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'ico', 'tif', 'tiff']);

/**
 * Fuish's own `file_type` enum, chosen by extension.
 *
 * A wrong-but-plausible value is worse than `stream`: the API stores the type and the client decides
 * from it whether to offer an inline preview, so a `.docx` sent as `stream` downloads as a nameless
 * blob. Anything not listed here is genuinely "some file" and goes as `stream`.
 */
const FILE_TYPE_BY_EXTENSION = {
  pdf: 'pdf',
  doc: 'doc',
  docx: 'doc',
  xls: 'xls',
  xlsx: 'xls',
  csv: 'stream',
  ppt: 'ppt',
  pptx: 'ppt',
  mp4: 'mp4',
  opus: 'opus',
};

/** Feishu's ceilings: 10 MB on the image endpoint, 30 MB on the file endpoint. */
export const IMAGE_MAX_BYTES = 10 * 1024 * 1024;
export const FILE_MAX_BYTES = 30 * 1024 * 1024;

/** How many uploaded keys are remembered. A few dozen files is already more than one chat sends. */
const UPLOAD_CACHE_LIMIT = 32;

/** Bytes, as a person says them. */
export function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

/** What a file is, for this channel's purposes. */
export function classifyFile(name) {
  const extension = extname(String(name ?? '')).slice(1).toLowerCase();
  if (IMAGE_EXTENSIONS.has(extension)) {
    return { kind: 'image', extension, fileType: 'stream', maxBytes: IMAGE_MAX_BYTES };
  }
  return {
    kind: 'file',
    extension,
    fileType: FILE_TYPE_BY_EXTENSION[extension] ?? 'stream',
    maxBytes: FILE_MAX_BYTES,
  };
}

/**
 * Resolve a path from the chat against the workspace it should live in.
 *
 * @param {string | undefined} root The session's working directory.
 * @param {string} input What the reader typed, or what the model named.
 * @param {{ allowAbsolute?: boolean }} [options] When `allowAbsolute` is true (used by Agent skill/reply delivery),
 *   explicit absolute paths on the local machine (e.g. `/tmp/shot.png`) are allowed even when outside `root`.
 * @returns {Promise<{ok: true, path: string, name: string, size: number, mtimeMs: number, kind: string, fileType: string}
 *   | {ok: false, why: string}>}
 */
export async function resolveArtifact(root, input, options: any = {}) {
  let wanted = String(input ?? '').trim();
  if (!wanted) return { ok: false, why: '没有给出路径（用法：![名称](路径)）。' };
  if (/^file:\/\//i.test(wanted)) {
    try {
      wanted = fileURLToPath(wanted);
    } catch {
      try {
        wanted = decodeURIComponent(wanted.replace(/^file:\/\/(localhost)?/i, ''));
      } catch {
        wanted = wanted.replace(/^file:\/\/(localhost)?/i, '');
      }
      if (process.platform === 'win32' && /^\/[a-zA-Z]:[\\/]/.test(wanted)) {
        wanted = wanted.slice(1);
      }
    }
  } else if (wanted === '~' || wanted.startsWith('~/') || wanted.startsWith('~\\')) {
    wanted = resolve(homedir(), wanted.slice(2));
  }

  const isExplicitAbsolute =
    (isAbsolute(wanted) || wanted.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(wanted)) &&
    !wanted.split(/[\\/]/).includes('..');
  const allowAbsolute = options?.allowAbsolute === true && isExplicitAbsolute;

  if (!root && !allowAbsolute) {
    return { ok: false, why: '这个对话还没有工作目录，先发一条消息让它开始。' };
  }

  let rootReal;
  if (root) {
    try {
      rootReal = await realpath(root);
    } catch {
      if (!allowAbsolute) return { ok: false, why: `工作目录已经不存在：${root}` };
    }
  }

  const candidate = rootReal ? resolve(rootReal, wanted) : resolve(wanted);
  let path;
  try {
    // `realpath` resolves the whole chain, so a symlink pointing outside is caught below rather than
    // followed — which is the difference between "a file in your project" and "any file you can read".
    path = await realpath(candidate);
  } catch {
    return { ok: false, why: `找不到这个文件：${wanted}` };
  }

  const insideRoot = rootReal && (path === rootReal || path.startsWith(rootReal + sep));
  if (!insideRoot) {
    if (!allowAbsolute) {
      return { ok: false, why: '只能发送当前工作目录里的文件。' };
    }
    // Even with allowAbsolute, refuse a symlink placed inside the workspace that points outside.
    if (rootReal && candidate.startsWith(rootReal + sep)) {
      return { ok: false, why: '只能发送当前工作目录里的文件。' };
    }
    const linkInfo = await lstat(candidate).catch(() => undefined);
    if (linkInfo?.isSymbolicLink()) {
      return { ok: false, why: '只能发送当前工作目录里的文件。' };
    }
  }

  let info;
  try {
    info = await stat(path);
  } catch {
    return { ok: false, why: `读不到这个文件：${wanted}` };
  }
  if (!info.isFile()) return { ok: false, why: '这是一个目录，不是文件。' };

  const name = basename(path);
  const { kind, fileType, maxBytes } = classifyFile(name);
  if (info.size === 0) return { ok: false, why: '这是一个空文件。' };
  if (info.size > maxBytes) {
    return {
      ok: false,
      why: `${formatBytes(info.size)} 超过飞书的上限（${
        kind === 'image' ? '图片 10 MB' : '文件 30 MB'
      }）。`,
    };
  }
  return { ok: true, path, name, size: info.size, mtimeMs: info.mtimeMs, kind, fileType };
}

/**
 * Upload-and-send, with the two provider limits and one cache.
 *
 * Deliberately does not own the *decision* to send: the command decides what the reader asked for, the
 * model decides what it produced, and this only carries bytes across.
 */
export class ArtifactSender {
  [key: string]: any;
  /**
   * @param {object} options
   * @param {import('../client/open-api/index.js').FeishuOpenApi} options.openApi
   * @param {{info: Function, warn: Function, debug: Function}} options.log
   */
  constructor({ openApi, log }: any) {
    this.openApi = openApi;
    this.log = log;
    /** @type {Map<string, string>} `path:size:mtime` → uploaded key. */
    this.uploaded = new Map<any, any>();
    /**
     * Bumped by {@link reset}: an `image_key`/`file_key` belongs to the app **and** the domain that
     * minted it, so after a credential change every cached key points at another tenant.
     */
    this.generation = 0;
  }

  /**
   * Forget every key. Called when the app or the domain changes.
   *
   * The same reason `IconUploader` and the spinner have one: a key is scoped to the tenant that minted
   * it, so a cache that survives a switch sends the *old* tenant's key — which fails, or points at
   * another app's file.
   */
  reset() {
    this.uploaded.clear();
    this.generation += 1;
  }

  /** Whether a key may still be cached: an upload started before a reset belongs to the old tenant. */
  generationIsCurrent(generation) {
    return this.generation === generation;
  }

  /** The cache key for one version of one file. */
  versionKey(path, size, mtimeMs) {
    return `${path}:${size}:${Math.round(Number(mtimeMs) || 0)}`;
  }

  async remember(key, value) {
    this.uploaded.delete(key);
    this.uploaded.set(key, value);
    while (this.uploaded.size > UPLOAD_CACHE_LIMIT) {
      this.uploaded.delete(this.uploaded.keys().next().value);
    }
  }

  /**
   * Upload bytes and send them into a chat.
   *
   * **Every method on this class answers with the same discriminated result** — `{ok: true, …}` when the
   * bytes are in the chat, `{ok: false, why}` when this side refused them — because the callers read it
   * strictly. That was not true of success until it had to be: `deliver` returned `{messageId, key,
   * uploaded}` with **no `ok` at all**, so `deliverAnswerImages`, which asks `ok === true`, classified
   * every delivered picture as a failure. The upload and the send happened; what did not happen was the
   * strip of the reference from the answer, so the card kept `![](/Users/…/shot.png)` and the sanitizer
   * turned it into a link to a path the reader cannot open — the picture arrived *and* the dead link did.
   *
   * @param {string} chatId
   * @param {{bytes: Uint8Array, name: string, kind: string, fileType: string}} input
   * @param {{cacheKey?: string, replyTo?: string, inThread?: boolean}} [options] An artifact that belongs to a
   *   topic is sent as a reply into it; `replyTo` is the message the reader triggered from.
   * @returns {Promise<{ok: true, messageId: string, key: string, uploaded: boolean}>} Throws when the
   *   provider refuses it; the `ok: false` shape belongs to the size checks in `sendPath`/`sendBytes`.
   */
  async deliver(chatId, input, options: any = {}) {
    const { bytes, name, kind, fileType } = input;
    const cached = options.cacheKey ? this.uploaded.get(options.cacheKey) : undefined;
    let key = cached;
    let uploaded = false;
    if (!key) {
      const generation = this.generation;
      key =
        kind === 'image'
          ? await this.openApi.uploadImage(bytes, { name })
          : await this.openApi.uploadFile(bytes, { name, fileType });
      uploaded = true;
      // An upload that was in flight across a credential change must not be cached: its key belongs to
      // the tenant that minted it, and the next send would reuse it under the new one.
      if (options.cacheKey && this.generationIsCurrent(generation)) this.remember(options.cacheKey, key);
    }
    const messageId =
      kind === 'image'
        ? await this.openApi.sendImage(chatId, key, options)
        : await this.openApi.sendFile(chatId, key, options);
    this.log.info('artifact delivered', { chatId, name, kind, bytes: bytes.length, uploaded });
    // **`ok: true` is explicit, and it is the contract every caller reads** — see this method's note.
    return { ok: true, messageId, key, uploaded };
  }

  /**
   * Send one file from the workspace.
   *
   * @param {string} chatId
   * @param {{path: string, name: string, size: number, kind: string, fileType: string, mtimeMs?: number}} file
   * @param {{mtimeMs?: number, replyTo?: string, inThread?: boolean}} [options]
   * @returns {Promise<{ok: true, messageId: string, key: string, uploaded: boolean, name: string,
   *   size: number, kind: string} | {ok: false, why: string}>}
   */
  async sendPath(chatId, file, options: any = {}) {
    const preStat = await stat(file.path).catch(() => undefined);
    const preTooBig = this.tooBigReason(file.name, preStat?.size ?? file.size ?? 0);
    if (preTooBig) return { ok: false, why: preTooBig };
    const bytes = await readFile(file.path);
    // **The cap is checked again after the read.** `resolveArtifact` measured the file before it was
    // opened, and a file that grew in between went to Feishu over the provider's limit — which answers
    // with the opaque rejection this module exists to avoid.
    const tooBig = this.tooBigReason(file.name, bytes.length);
    if (tooBig) return { ok: false, why: tooBig };
    // **The cache key comes from what was read, not from the `stat` that preceded it.** Several
    // filesystems keep whole seconds of mtime while the key rounded to milliseconds, so a same-size
    // rewrite inside that window — or a `cp -p`, an unzip, a reproducible build — hit the cache and
    // delivered the *previous* content while the command answered 「已发送」.
    const fresh = (await stat(file.path).catch(() => undefined)) ?? preStat;
    const result = await this.deliver(
      chatId,
      { bytes, name: file.name, kind: file.kind, fileType: file.fileType },
      {
        // The topic the reader is in, if any: a file sent at chat level would land outside it.
        replyTo: options.replyTo,
        inThread: options.inThread,
        // An explicit `mtimeMs` wins: it is how a caller *states* the version it is sending, and the
        // only production caller passes none — so this is the post-read value whenever it matters.
        cacheKey: this.versionKey(
          file.path,
          bytes.length,
          options.mtimeMs ?? fresh?.mtimeMs ?? file.mtimeMs,
        ),
      },
    );
    return { ...result, name: file.name, size: bytes.length, kind: file.kind };
  }

  /** The refusal for bytes over the provider's limit for this kind, or undefined. */
  tooBigReason(name, size) {
    const classified = classifyFile(name);
    if (size <= classified.maxBytes) return undefined;
    return `这个文件 ${formatBytes(size)}，超过了 ${formatBytes(classified.maxBytes)} 的上限，发不过去。`;
  }

  /**
   * Send bytes that have no file on disk — a long answer, a diff, a log that was never written out.
   *
   * The reason this exists rather than "write a temp file and call `sendPath`": the workspace is the
   * reader's own repository, and a channel that litters it with artifacts it invented is a channel
   * people stop trusting with a `git status`.
   *
   * @returns {Promise<{ok: true, messageId: string, key: string, uploaded: boolean, name: string,
   *   size: number, kind: string} | {ok: false, why: string}>} The same discriminated result as
   *   {@link ArtifactSender#sendPath}.
   */
  async sendBytes(chatId, { bytes, name }: any, options: any = {}) {
    const classified = classifyFile(name);
    // This path never checked a size at all — it is meant for text the channel produced itself, but
    // "meant to" is not a bound.
    const tooBig = this.tooBigReason(name, bytes.length);
    if (tooBig) return { ok: false, why: tooBig };
    const result = await this.deliver(
      chatId,
      {
        bytes,
        name,
        kind: classified.kind,
        fileType: classified.fileType,
      },
      // Anchored like `sendPath`: a file that completes a card belongs under that card, in its topic.
      { replyTo: options.replyTo, inThread: options.inThread },
    );
    return { ...result, name, size: bytes.length, kind: classified.kind };
  }
}