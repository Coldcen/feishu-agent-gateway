/**
 * The pictures an answer references, sent into the chat as real images.
 *
 * **The Web GUI draws these and a Feishu card cannot.** A card renders markdown, but `![](path)` is a
 * *local* path: the browser fetches it because it is on the same machine, and the card has no way to —
 * so the reader got the literal markup, or nothing, while the same reply was illustrated on the other
 * surface. The file is resolved against the session's own directory (the containment `/file` uses) and
 * sent as a real picture.
 *
 * **The order against `lib/render.js` is load-bearing, and it is written down here so it cannot be
 * reversed by accident.** `sanitizeFeishuCardMarkdown` also rewrites image syntax — it downgrades
 * anything that is not a Feishu `img_key` to a plain link — but it runs only at *render* time and does
 * not touch `state.answer`. Delivery therefore happens first, on the raw text, and a reference is
 * stripped for exactly the files that went out: one that could not be resolved stays where it is,
 * because a path the reader can still act on beats a picture that silently never arrived.
 *
 * What the two modules **do** share is the one definition of the syntax itself ({@link
 * imageReferences}), because they are reading the same markdown: see that function for the
 * angle-bracketed destination that both of them used to get wrong.
 *
 * @module src/channels/feishu/bridge/reply/images
 */

import { resolveArtifact } from '../artifacts.js';
import { imageReferences, imageTarget } from '../../../../shared/render.js';

/**
 * The pictures the answer references, as `{ raw, target }`.
 *
 * Only markdown image syntax, and only paths — a URL is somebody else's picture and this channel
 * has no business fetching it, so it stays a link for the reader.
 *
 * **The pattern comes from `lib/render.js` instead of being written out again here.** The two readers of
 * this syntax have to agree about what a destination *is*, and for a release they did not: the angle
 * brackets of CommonMark's `![](</Users/…>)` were captured as part of the path, so the file was looked up
 * under a relative name that began with `<`, and the reference was left in the text for the sanitizer to
 * turn into a dead link. One definition is the only thing that keeps the two from drifting apart again.
 */
function isRemoteUrl(target) {
  if (target.startsWith('//')) return true;
  if (/^file:\/\//i.test(target)) return false;
  return /^[a-z][a-z0-9+.-]*:/i.test(target);
}

function answerImageRefs(answer) {
  const refs: any[] = [];
  for (const match of imageReferences(answer)) {
    const target = imageTarget(match);
    if (!target) continue;
    if (isRemoteUrl(target)) continue;
    refs.push({ raw: match[0], target });
  }
  // Also support explicit `[feishu-send](path)` or `[feishu-send: label](<path>)` skill links.
  if (typeof answer === 'string' && answer.includes('feishu-send')) {
    const skillRe = /\[feishu-send(?::[^\]]*)?\]\(\s*(?:<([^>\n]+)>|([^)\s]+))(?:\s+"[^"]*")?\s*\)/gi;
    let m;
    while ((m = skillRe.exec(answer)) !== null) {
      const target = (m[1] ?? m[2] ?? '').trim();
      if (!target || isRemoteUrl(target)) continue;
      refs.push({ raw: m[0], target });
    }
  }
  return refs;
}

/**
 * Send the pictures and files the answer references, and take those references out of the answer.
 *
 * **The Web GUI draws these and a Feishu card cannot.** A card renders markdown, but `![](path)` is a
 * *local* path: the browser fetches it because it is on the same machine, and the card has no way to
 * — so the reader got the literal markup, or nothing, while the same reply was illustrated on the
 * other surface. The file is resolved against the session's own directory (or an explicit local path)
 * and sent as a real picture or file, and the reference is removed from the text **only for the files
 * that actually went out**: one that could not be resolved stays where it is, because a path the
 * reader can still see beats a picture that silently never arrived.
 *
 * Runs before the terminal card is built, so the strip is part of the text that is written rather than
 * a second write on a card that is already final.
 *
 * @returns {Promise<{sent: number, failed: number, refs: string[]}>}
 */
export async function prepareAnswerImages(manager, state) {
  const refs = answerImageRefs(state.answer);
  if (refs.length === 0 || !manager.artifacts?.sendPath) return { pending: [], stripRefs: [] };
  if (!state.cwd && state.sessionId && typeof manager.router?.sessionCwd === 'function') {
    const lookedUp = await manager.router.sessionCwd(state.sessionId).catch(() => undefined);
    if (lookedUp?.cwd) state.cwd = lookedUp.cwd;
  }
  state.imagesSent ??= new Set<any>();
  const pending: Array<{ ref: { raw: string; target: string }; file: any }> = [];
  const stripRefs: string[] = [];
  const queuedPaths = new Set<string>();

  for (const ref of refs) {
    const file: any = await resolveArtifact(state.cwd, ref.target, { allowAbsolute: true }).catch(
      () => /** @type {const} */ ({ ok: false, why: '无法读取' }),
    );
    if (file?.ok !== true) {
      manager.trail?.recordAlways?.('answer.image', {
        conversationKey: state.conversationKey,
        target: ref.target,
        ok: false,
        why: file?.why,
      });
      manager.log.debug('an image the answer referenced could not be resolved', {
        conversationKey: state.conversationKey,
        target: ref.target,
        why: file?.why,
      });
      continue;
    }
    stripRefs.push(ref.raw);
    if (state.imagesSent.has(file.path) || queuedPaths.has(file.path)) {
      continue;
    }
    queuedPaths.add(file.path);
    pending.push({ ref, file });
  }
  return { pending, stripRefs };
}

export async function sendPreparedAnswerImages(manager, state, pending: Array<{ ref: { raw: string; target: string }; file: any }>) {
  if (!Array.isArray(pending) || pending.length === 0 || !manager.artifacts?.sendPath) {
    return { sent: 0, failed: 0, refs: [] };
  }
  state.imagesSent ??= new Set<any>();
  const delivered: string[] = [];
  let failed = 0;

  for (const { ref, file } of pending) {
    const trigger = state.trigger ?? manager.triggers?.get?.(state.conversationKey);
    const inThread = Boolean(trigger?.threadId);
    const replyTo = state.messageId ?? (inThread ? trigger?.messageId : undefined);
    const result = await manager.artifacts
      .sendPath(state.chatId, file, {
        replyTo,
        inThread,
      })
      .catch((error) => ({ ok: false, why: String(error?.message ?? error) }));
    const okay = result?.ok === true;
    manager.trail?.recordAlways?.('answer.image', {
      conversationKey: state.conversationKey,
      name: file.name,
      bytes: file.size,
      ok: okay,
      ...(okay ? {} : { target: ref.target, why: result?.why }),
    });
    if (!okay) {
      failed += 1;
      state.imagesSent.delete(file.path);
      continue;
    }
    if (result?.messageId) {
      state.botMessageIds?.add?.(result.messageId);
      manager.noteBotMessage?.(state.conversationKey, result.messageId);
    }
    state.imagesSent.add(file.path);
    delivered.push(ref.raw);
  }
  return { sent: delivered.length, failed, refs: delivered };
}

export async function deliverAnswerImages(manager, state) {
  const { pending, stripRefs } = await prepareAnswerImages(manager, state);
  if (pending.length === 0) {
    return { sent: stripRefs.length, failed: 0, refs: stripRefs };
  }
  const sent = await sendPreparedAnswerImages(manager, state, pending);
  const failedRaw = new Set(
    pending.filter((item) => !state.imagesSent?.has?.(item.file.path)).map((item) => item.ref.raw),
  );
  const effectiveRefs = stripRefs.filter((raw) => !failedRaw.has(raw));
  return { sent: sent.sent, failed: sent.failed, refs: effectiveRefs };
}

/** Take the references that were delivered out of the answer, without leaving a gap where they were. */
export function stripAnswerImages(state, refs) {
  if (!refs || refs.length === 0) return;
  let answer = state.answer;
  for (const raw of refs) answer = answer.replace(raw, '');
  // A reference on its own line leaves an empty line behind, and a run of them leaves a paragraph of
  // nothing. Collapsed rather than removed outright: the text on either side may be two paragraphs the
  // author separated with the picture.
  const cleaned = answer.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  state.answer = cleaned || '已发送。';
}
