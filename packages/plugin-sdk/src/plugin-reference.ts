export type PluginViewCaptureInput = {
  viewId: string;
  sessionId: string;
  rect?: { x: number; y: number; width: number; height: number };
};

export type PluginViewCaptureResult = { mimeType: "image/png"; data: string; width: number; height: number };

export type PluginReferenceInput = {
  label: string;
  description?: string;
  data?: Record<string, unknown>;
  viewId?: string;
  location?: string;
};

export type PluginReference = PluginReferenceInput & { version: 1; pluginId: string };
export type PluginInsertReferencesInput = { sessionId: string; references: PluginReferenceInput[] };
export type PluginInsertReferencesResult = { inserted: number };

export type PluginComposerAttachmentInput = {
  name?: string;
  mimeType: string;
  /** Pure Base64 payload (matching `PluginViewCaptureResult.data`). */
  data: string;
};
export type PluginInsertAttachmentsInput = {
  sessionId: string;
  attachments: PluginComposerAttachmentInput[];
};
export type PluginInsertAttachmentsResult = { inserted: number };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const pluginIdPattern = "[a-z0-9]+(?:\\.[a-z0-9_-]+)+";
const validPluginId = new RegExp(`^${pluginIdPattern}$`);
const blockPattern = `\\[插件引用:(${pluginIdPattern})\\]\\r?\\n([^\\r\\n]+)\\r?\\n\\[/插件引用\\]`;

function fields(input: unknown): PluginReferenceInput {
  if (!isRecord(input) || typeof input.label !== "string" || !input.label.trim()) {
    throw new TypeError("a plugin reference requires a non-empty label");
  }
  const { label, description, data, viewId, location } = input;
  if (description !== undefined && typeof description !== "string" ||
    viewId !== undefined && (typeof viewId !== "string" || !viewId.trim()) ||
    location !== undefined && typeof location !== "string" ||
    data !== undefined && !isRecord(data)) {
    throw new TypeError("invalid plugin reference fields");
  }
  return { label, description, data, viewId, location };
}

/** Serialize a v1 reference as an opening line, one JSON line and a closing line. */
export function serializePluginReference(pluginId: string, input: PluginReferenceInput): string {
  if (!validPluginId.test(pluginId)) throw new TypeError("invalid plugin reference owner");
  const json = JSON.stringify({ version: 1, ...fields(input) }).replace(/[\u2028\u2029\uE000-\uF8FF\uFFFC]/g,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
  return `[插件引用:${pluginId}]\n${json}\n[/插件引用]`;
}

/** Offsets are UTF-16 offsets in the original message. Malformed blocks remain text. */
export function pluginReferenceSpans(text: string): { start: number; end: number; reference: PluginReference }[] {
  const spans: { start: number; end: number; reference: PluginReference }[] = [];
  for (const match of text.matchAll(new RegExp(blockPattern, "g"))) {
    try {
      const payload: unknown = JSON.parse(match[2]);
      if (!isRecord(payload) || payload.version !== 1) continue;
      const start = match.index!;
      spans.push({ start, end: start + match[0].length, reference: { ...fields(payload), version: 1, pluginId: match[1] } });
    } catch {
      // An invalid block stays visible as plain text.
    }
  }
  return spans;
}
