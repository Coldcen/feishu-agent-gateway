/**
 * Machine translation (`POST /open-apis/translation/v1/text/translate`).
 *
 * One family of `FeishuOpenApi`. The call uses the same tenant token as every other channel request,
 * so the CoT translator does not keep a second Feishu credential. The documented ceiling is 1,000
 * characters and 20 QPS per tenant; the caller (`thought-translate.ts`) stays under both and treats
 * every failure as "show the original text".
 *
 * Scope: `translation:text` (文本翻译). A tenant on the free edition cannot call it. Neither case is
 * fatal here — the error reaches the translator, which stops calling and keeps the reasoning in its
 * original language.
 *
 * @module src/channels/feishu/client/open-api/translate
 */

import { FeishuApiError } from './errors.js';

const TRANSLATE_PATH = '/open-apis/translation/v1/text/translate';
/** A thought span that has not come back in a couple of seconds is shown untranslated. */
const TRANSLATE_TIMEOUT_MS = 2_500;

export const translateMethods = {
  /**
   * Translate one span. `text` must already be within the 1,000-character API limit.
   * @returns the translated string (`data.text`)
   */
  async translateText(
    this: any,
    {
      sourceLanguage,
      targetLanguage,
      text,
      glossary,
    }: {
      sourceLanguage?: string;
      targetLanguage?: string;
      text?: string;
      glossary?: Array<{ from?: string; to?: string }>;
    },
  ) {
    const source = String(sourceLanguage ?? '').trim();
    const target = String(targetLanguage ?? '').trim();
    const body = String(text ?? '');
    if (!source || !target || !body.trim()) {
      throw new FeishuApiError('translate requires source_language, target_language and text', { code: 1140101 });
    }
    if (body.length > 1_000) {
      throw new FeishuApiError('translate text exceeds 1000 characters', { code: 1140101 });
    }
    const terms = (Array.isArray(glossary) ? glossary : [])
      .map((term) => ({ from: String(term?.from ?? ''), to: String(term?.to ?? '') }))
      .filter((term) => term.from && term.to)
      .slice(0, 128);
    const json = await this.request(
      'POST',
      TRANSLATE_PATH,
      {
        source_language: source,
        target_language: target,
        text: body,
        ...(terms.length > 0 ? { glossary: terms } : {}),
      },
      { timeoutMs: TRANSLATE_TIMEOUT_MS },
    );
    const translated = json?.data?.text;
    if (typeof translated !== 'string' || !translated.trim()) {
      throw new FeishuApiError('translate returned no text', { code: 'bad_response' });
    }
    return translated;
  },
};
