/**
 * Outbound keyword redaction: the last stop before text leaves for Feishu.
 *
 * One flat config list — `redactKeywords` in `gateway-config.json` — and two choke points that
 * together see every outbound byte: `open-api/request.ts` (messages, CoT, panels, chats) and
 * `CardKitClient.raw` (the live card the answer streams into). Anything the *model* reads — prompts,
 * session events, retry originals — never passes through here, so masking cannot pollute context.
 *
 * Matching is literal substring, **case-insensitive** (`x-username` also masks `X-Username`), done
 * by an index scan over lowercased text rather than a regex, so keywords stay plain strings with no
 * escaping pitfalls. First-keyword-wins-per-occurrence. A keyword that collides with an opaque id
 * (`image_key`, a callback value) would break that element, so ids do not belong in the list.
 *
 * @module src/channels/feishu/client/redaction
 */

/** The mask every occurrence is replaced with. Fixed on purpose: one list, one behaviour. */
const MASK = '***';

/**
 * Replace every case-insensitive occurrence of one keyword. An index scan over a lowercased copy:
 * regex-free, so a keyword is always a plain literal — `(`, `+`, `*` need no escaping — and the
 * original casing of the untouched surroundings survives byte for byte.
 */
function redactOne(text: string, keyword: string): string {
  const needle = keyword.toLowerCase();
  if (!needle) return text;
  const haystack = text.toLowerCase();
  let at = haystack.indexOf(needle);
  if (at < 0) return text;
  let out = '';
  let cursor = 0;
  while (at >= 0) {
    out += text.slice(cursor, at) + MASK;
    cursor = at + needle.length;
    at = haystack.indexOf(needle, cursor);
  }
  return out + text.slice(cursor);
}

/** Replace every literal, case-insensitive occurrence of the keywords in one string. */
function redactText(text: string, keywords: string[]): string {
  let out = text;
  for (const keyword of keywords) {
    if (!keyword) continue;
    out = redactOne(out, keyword);
  }
  return out;
}

/**
 * Deep-copy a payload with every string redacted. Non-strings pass through untouched; the source is
 * never mutated, because callers reuse the objects they hand to the SDK across retries and updates.
 */
export function redactOutbound<T>(value: T, keywords: string[]): T {
  if (!keywords || keywords.length === 0) return value;
  if (typeof value === 'string') return redactText(value, keywords) as unknown as T;
  if (Array.isArray(value)) return value.map((item) => redactOutbound(item, keywords)) as unknown as T;
  if (value && typeof value === 'object') {
    const out: Record<string, any> = {};
    for (const [key, item] of Object.entries(value as Record<string, any>)) out[key] = redactOutbound(item, keywords);
    return out as T;
  }
  return value;
}

/**
 * Wrap a raw Feishu SDK client so every call's `data` payload is redacted on the way out.
 *
 * `CardKitClient` reaches the element-level API through `channel.rawClient`; rather than masking at
 * each of its ten-odd call sites (and missing the eleventh someone adds later), the client is wrapped
 * once: nested namespaces resolve through the wrapper, and any method invoked with a `{ data }`
 * argument has that `data` deep-redacted before the call goes through. `path` (ids), query
 * parameters and byte uploads are left alone.
 */
export function withOutboundRedaction<T extends object>(client: T, getKeywords: () => string[]): T {
  const wrap = (target: any): any =>
    new Proxy(target, {
      get(rawTarget, prop) {
        const value = Reflect.get(rawTarget, prop, rawTarget);
        if (typeof value === 'function') {
          return (...args: any[]) => {
            const keywords = getKeywords() ?? [];
            const first = args[0];
            if (keywords.length === 0 || !first || typeof first !== 'object' || !('data' in first)) {
              return value.apply(rawTarget, args);
            }
            return value.apply(rawTarget, args.map((arg, index) => (
              index === 0 && arg && typeof arg === 'object' && 'data' in arg
                ? { ...arg, data: redactOutbound(arg.data, keywords) }
                : arg
            )));
          };
        }
        if (value && typeof value === 'object') return wrap(value);
        return value;
      },
    });
  return wrap(client);
}
