/**
 * Session references: `pi-desktop://session/<id>` links a Composer draft carries.
 *
 * The link is the whole interaction — no new Composer trigger symbol — and the
 * transcript shows it as a card next to the user's words. Electron main is the
 * only writer: it reads the referenced conversation through the host, refuses
 * what this conversation may not pull, and attaches a bounded excerpt that
 * travels with the message from then on.
 */
import { COMPOSER_REFERENCES, type ComposerReferences } from "@pi-desktop/agent-host";
import { explicitSessionTargets, MAX_SESSION_LINKS_PER_MESSAGE, parseSessionLinks, type MessageAttachment, type ProjectGroupRecord } from "@pi-desktop/shared";
import { resolve } from "node:path";
import type { HostProcess } from "./host-process";
import type { Logger } from "./logger";

// 仅主窗口原始输入可授权跨项目读取；序列化、语音和命令展开不携带授权。
export function markComposerReferences(input: unknown): void {
  if (!input || typeof input !== "object" || !("content" in input) || typeof input.content !== "string") return;
  if (("voiceOrigin" in input && input.voiceOrigin) || ("sessionMessageId" in input && input.sessionMessageId)) return;
  if (!("composerInputTargets" in input) || !Array.isArray(input.composerInputTargets)) return;
  const evidence = new Set(input.composerInputTargets.slice(0, MAX_SESSION_LINKS_PER_MESSAGE));
  const confirmed = explicitSessionTargets(input.content).filter(id => evidence.has(id));
  if (confirmed.length) (input as ComposerReferences)[COMPOSER_REFERENCES] = Object.freeze(confirmed);
}

export function composerReferences(input: object): ComposerReferences {
  const ids = (input as ComposerReferences)[COMPOSER_REFERENCES];
  return ids ? { [COMPOSER_REFERENCES]: ids } : {};
}

export function withReferenceStatus(content: string, request: { sessionId: string; content: string }, attachments: MessageAttachment[]): string {
  const targets = composerReferences(request)[COMPOSER_REFERENCES] ?? explicitSessionTargets(request.content);
  const missing = targets.filter(id => id !== request.sessionId && !attachments.some(item => item.ref === id));
  return missing.length
    ? content + "\n\n<session_reference_unavailable> No excerpt was attached for: " + missing.join(", ") + ". </session_reference_unavailable>"
    : content;
}

/** Newest messages read from the referenced conversation. */
export const SESSION_REFERENCE_MESSAGE_LIMIT = 40;
/** Per-field cap for one referenced message. */
export const SESSION_REFERENCE_CONTENT_LIMIT = 8 * 1024;
/** Whole excerpt cap; the model gets a bounded quotation, never a whole session. */
export const SESSION_REFERENCE_TOTAL_LIMIT = 16 * 1024;

type ReferencedMessage = {
  role?: string;
  content?: string;
  toolName?: string;
  isError?: boolean;
};

type ReferencedSession = {
  id?: string;
  title?: string;
  projectPath?: string;
  projectKey?: string;
  temporaryWorkspacePath?: string;
  messages?: ReferencedMessage[];
};

/** The words the model sees for one referenced conversation. */
export function formatSessionExcerpt(
  session: ReferencedSession,
  limit = SESSION_REFERENCE_TOTAL_LIMIT,
): string {
  const title = (session.title || session.id || "").trim();
  const lines: string[] = [];
  const messages = [...(session.messages ?? [])].reverse();
  let used = 0;
  let omitted = 0;
  for (const message of messages) {
    const text = (message.content ?? "").trim();
    if (!text) continue;
    const role = message.toolName
      ? `tool ${message.toolName}`
      : message.role === "assistant"
        ? "assistant"
        : "user";
    const line = `${role}: ${text}`;
    if (used + line.length > limit) {
      omitted += 1;
      continue;
    }
    used += line.length;
    lines.unshift(line);
  }
  if (!lines.length) return "";
  const head = [
    `Referenced conversation "${title}" (${session.id ?? "unknown"}).`,
    `${lines.length} message${lines.length === 1 ? "" : "s"} shown in order, newest last` +
      (omitted ? `, ${omitted} earlier message${omitted === 1 ? "" : "s"} omitted for length.` : "."),
  ].join(" ");
  return [head, "", ...lines].join("\n");
}

/** Compare project and temporary-session roots with the host platform's path rules. */
function canonicalProject(path: string | undefined): string {
  const value = path?.trim();
  if (!value) return "";
  if (value.startsWith("remote-project:")) return value;
  const normalized = resolve(/^[a-z]:[\\/]/i.test(value) ? value.replaceAll("\\", "/") : value).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function referenceScope(session: Pick<ReferencedSession, "projectPath" | "projectKey" | "temporaryWorkspacePath">): string {
  if (session.projectKey) return `key:${session.projectKey}`;
  return session.projectPath?.trim()
    ? `project:${canonicalProject(session.projectPath)}`
    : `temporary:${canonicalProject(session.temporaryWorkspacePath)}`;
}

/** 旧会话可能只保存变更前的主目录。原项目持有主根，副根仅在归属唯一时可用于解析。 */
async function localProjectIndex(host: HostProcess) {
  const { groups } = await host.call<{ groups: ProjectGroupRecord[] }>("project.groups.list", {});
  const owners = new Map<string, ProjectGroupRecord | null>();
  const local = groups.filter(group => !group.remote);
  for (const group of local) {
    for (const root of group.roots) {
      const key = canonicalProject(root.path);
      owners.set(key, owners.has(key) ? null : group);
    }
  }
  for (const group of local) {
    if (!group.projectKey) owners.set(canonicalProject(group.primaryPath ?? group.roots[0]?.path), group);
  }
  return (path: string, key?: string) => {
    if (key) return local.find(group => group.projectKey === key && group.roots.some(root => canonicalProject(root.path) === path));
    const owner = owners.get(path);
    return owner?.projectKey ? undefined : owner;
  };
}

/** 仅明确指定的本地会话可跨项目读取，临时目录和同目录独立项目仍按原作用域隔离。 */
export async function resolveSessionReferences({
  host,
  logger,
  sessionId,
  projectPath,
  projectKey,
  temporaryWorkspacePath,
  content,
  [COMPOSER_REFERENCES]: explicit = [],
}: ComposerReferences & {
  host: HostProcess;
  logger: Pick<Logger, "app">;
  sessionId: string;
  projectPath?: string;
  projectKey?: string;
  temporaryWorkspacePath?: string;
  content: string;
}): Promise<MessageAttachment[]> {
  const links = parseSessionLinks(content);
  const candidates = explicit.every(id => links.includes(id)) ? links : [...new Set([...explicit, ...links])];
  const ids = candidates.filter(id => id !== sessionId).slice(0, MAX_SESSION_LINKS_PER_MESSAGE);
  if (!ids.length) return [];
  const attachments: MessageAttachment[] = [];
  const current = referenceScope({ projectPath, projectKey, temporaryWorkspacePath });
  const path = canonicalProject(projectPath);
  let index: ReturnType<typeof localProjectIndex> | undefined;
  for (const id of ids) {
    try {
      const { session: summary } = await host.call<{ session?: ReferencedSession }>("session.getMetadata", { id });
      if (!summary || summary.id !== id) {
        logger.app("session", "warn", "session reference not found", {
          sessionId,
          data: id,
        });
        continue;
      }
      const source = canonicalProject(summary.projectPath);
      let allowed = referenceScope(summary) === current;
      if (!allowed && path && source && path !== source && !path.startsWith("remote-project:") && !source.startsWith("remote-project:")) {
        index ??= localProjectIndex(host);
        const owner = await index;
        const from = owner(path, projectKey);
        const to = owner(source, summary.projectKey);
        allowed = !!from && !!to && (from === to || explicit.includes(id));
      }
      if (!allowed) {
        logger.app("session", "warn", "session reference outside this project was skipped", {
          sessionId,
          data: id,
        });
        continue;
      }
      const { session: referenced } = await host.call<{ session?: ReferencedSession }>("session.get", {
        id,
        messageLimit: SESSION_REFERENCE_MESSAGE_LIMIT,
        contentLimit: SESSION_REFERENCE_CONTENT_LIMIT,
      });
      if (referenced?.id !== id || referenceScope(referenced) !== referenceScope(summary) || canonicalProject(referenced.projectPath) !== source) {
        logger.app("session", "warn", "session reference changed during resolution", { sessionId, data: id });
        continue;
      }
      const text = formatSessionExcerpt(referenced);
      if (!text) continue;
      attachments.push({
        kind: "session",
        name: (referenced.title || id).trim(),
        ref: id,
        text,
      });
    } catch (error) {
      logger.app("session", "warn", "session reference read failed", {
        sessionId,
        data: `${id}: ${String(error)}`,
      });
    }
  }
  return attachments;
}
