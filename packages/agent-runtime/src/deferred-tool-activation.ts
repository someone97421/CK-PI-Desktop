/**
 * Reusable policy for on-demand tool discovery (`ToolSearch`) and
 * prompt-time pre-activation from structured plugin references (`[插件引用:<pluginId>]`).
 *
 * Kept pure and independent of `DesktopAgentRuntime` so both `promptTurn` and
 * `acceptSteering` share one source of truth and upstream merges stay minimal.
 */

export const DEFAULT_AUTO_ACTIVATE_PLUGIN_TOOL_LIMIT = 8;
export const DEFAULT_TOOL_SEARCH_LIMIT = 4;
export const MAX_BATCH_TOOL_SEARCH_LIMIT = 16;

export type DeferredToolCandidate = {
  name: string;
  description: string;
};

export type PluginToolActivationIdentity = {
  name: string;
  mcpServerId?: string;
  pluginId?: string;
  activateOnReference?: boolean;
};

const PLUGIN_REFERENCE_BLOCK_RE =
  /\[插件引用:([a-z0-9]+(?:\.[a-z0-9_-]+)+)\]\r?\n([^\r\n]+)\r?\n\[\/插件引用\]/g;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Extract unique plugin IDs from valid v1 plugin reference blocks (`docs/PLUGIN-EMBEDDING.md`).
 * Malformed blocks remain plain text and never trigger tool activation.
 */
export function extractReferencedPluginIds(text: string): string[] {
  if (!text.includes("[插件引用:")) return [];
  const referenced = new Set<string>();
  for (const match of text.matchAll(PLUGIN_REFERENCE_BLOCK_RE)) {
    try {
      const payload: unknown = JSON.parse(match[2]);
      if (!isRecord(payload) || payload.version !== 1) continue;
      if (typeof payload.label !== "string" || !payload.label.trim()) continue;
      referenced.add(match[1]);
    } catch {
      // Malformed reference block stays plain text.
    }
  }
  return [...referenced];
}

/**
 * Resolve deferred plugin tools that should be pre-activated for a prompt containing
 * plugin references.
 *
 * - If a referenced plugin marks any tools with `activateOnReference: true`, only
 *   those marked tools are activated (keeping large plugin catalogs lean).
 * - Otherwise, small plugins (<= DEFAULT_AUTO_ACTIVATE_PLUGIN_TOOL_LIMIT) activate
 *   all of their allowed tools automatically; large unmarked plugins stay on-demand.
 */
export function resolveReferencedPluginTools(
  text: string,
  pluginTools: readonly PluginToolActivationIdentity[],
  available: (name: string) => boolean,
): string[] {
  const referencedIds = extractReferencedPluginIds(text);
  if (referencedIds.length === 0) return [];
  const names = new Set<string>();
  for (const pluginId of referencedIds) {
    const prefix = `plugin_${pluginId.replace(/[^a-zA-Z0-9_]/g, "_")}_`;
    const owned = pluginTools.filter((tool) =>
      !tool.mcpServerId &&
      (tool.pluginId === pluginId || (tool.pluginId === undefined && tool.name.startsWith(prefix))) &&
      available(tool.name),
    );
    if (owned.length === 0) continue;
    const marked = owned.filter((tool) => tool.activateOnReference === true);
    const selected = marked.length > 0
      ? marked
      : owned.length <= DEFAULT_AUTO_ACTIVATE_PLUGIN_TOOL_LIMIT
        ? owned
        : [];
    for (const tool of selected) names.add(tool.name);
  }
  return [...names];
}

/**
 * Rank and select deferred tools for `ToolSearch`.
 *
 * Supports single exact/prefix/capability queries (bounded to 4 results) as well as
 * multi-term batch queries (including leading `+` prefixes): each distinct term first
 * claims its best name match so one broad prefix cannot crowd out other requested tools.
 */
export function searchDeferredTools(
  query: string,
  candidates: readonly DeferredToolCandidate[],
): string[] {
  const normalizedQuery = query.toLowerCase().trim().replace(/^\++/, "");
  if (!normalizedQuery) return [];
  const terms = [...new Set(
    normalizedQuery
      .split(/[\s,;|/]+/)
      .map((term) => term.replace(/^\++/, ""))
      .filter(Boolean),
  )];
  if (terms.length === 0) return [];

  const ranked = candidates
    .map((candidate) => {
      const normalizedName = candidate.name.toLowerCase();
      const description = candidate.description.toLowerCase();
      let score = 0;
      if (normalizedName === normalizedQuery) score += 10_000;
      else if (normalizedName.endsWith(`_${normalizedQuery}`)) score += 5_000;
      else if (normalizedName.includes(normalizedQuery)) score += 2_000;
      for (const term of terms) {
        if (normalizedName === term) score += 2_000;
        else if (normalizedName.endsWith(`_${term}`)) score += 1_000;
        else if (normalizedName.includes(term)) score += 300;
        if (description.includes(term)) score += 25;
      }
      return { name: candidate.name, normalizedName, score };
    })
    .filter((entry) => entry.score > 0)
    .sort((left, right) => right.score - left.score || left.name.length - right.name.length);

  if (terms.length <= 1) {
    return ranked.slice(0, DEFAULT_TOOL_SEARCH_LIMIT).map((entry) => entry.name);
  }

  const picked: string[] = [];
  const pickedSet = new Set<string>();
  for (const term of terms) {
    if (picked.length >= MAX_BATCH_TOOL_SEARCH_LIMIT) break;
    const best = ranked
      .filter((entry) => !pickedSet.has(entry.name) && entry.normalizedName.includes(term))
      .sort((left, right) => {
        const rankOf = (name: string) => (name === term ? 3 : name.endsWith(`_${term}`) ? 2 : 1);
        return rankOf(right.normalizedName) - rankOf(left.normalizedName)
          || left.name.length - right.name.length
          || right.score - left.score;
      })[0];
    if (best) {
      picked.push(best.name);
      pickedSet.add(best.name);
    }
  }

  const limit = Math.max(DEFAULT_TOOL_SEARCH_LIMIT, Math.min(picked.length, MAX_BATCH_TOOL_SEARCH_LIMIT));
  for (const entry of ranked) {
    if (picked.length >= limit) break;
    if (!pickedSet.has(entry.name)) {
      picked.push(entry.name);
      pickedSet.add(entry.name);
    }
  }
  return picked;
}
