/** Compatibility for claude-agent-acp 0.94.0. Remove once the bundled v1 renderer handles advisor results. */
let target: string;
export function initialize(url: string) { target = url; }

export async function load(url: string, context: unknown, nextLoad: any) {
  const loaded = await nextLoad(url, context);
  if (url !== target) return loaded;
  const source = Buffer.from(loaded.source).toString('utf8');
  const anchor = /for \(const chunk of content\) \{(?=\n        let update = null;)/g;
  if (source.match(anchor)?.length !== 1) throw new Error('Unexpected Claude ACP advisor renderer layout');
  // Normalize only the ACP display copy: the SDK transcript (including encrypted advice)
  // remains untouched. Use the normal result path to settle hooks, cache and emitted IDs.
  return { ...loaded, source: source.replace(anchor, `for (let chunk of content) {
        if (chunk.type === "advisor_tool_result" && typeof chunk.tool_use_id === "string") {
            const kind = chunk.content?.type;
            if (kind === "advisor_result" || kind === "advisor_redacted_result" || kind === "advisor_tool_result_error") {
                const failed = kind === "advisor_tool_result_error";
                chunk = { type: "tool_result", tool_use_id: chunk.tool_use_id, is_error: failed,
                    content: kind === "advisor_result" ? chunk.content.text : JSON.stringify(chunk.content, null, 2) };
            }
        }`) };
}
