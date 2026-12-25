/**
 * Session references: `pi-desktop://session/<id>` links a Composer draft carries.
 *
 * The link is the whole interaction — no new Composer trigger symbol — and the
 * transcript shows it as a card next to the user's words. Electron main is the
 * only writer: it reads the referenced conversation through the host, refuses
 * what this conversation may not pull, and attaches a bounded excerpt that
 * travels with the message from then on.
 */
import { parseSessionLinks, type MessageAttachment, type ProjectGroupRecord } from "@pi-desktop/shared";
import { resolve } from "node:path";
import type { HostProcess } from "./host-process";
import type { Logger } from "./logger";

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
  const normalized = resolve(value).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function referenceScope(session: Pick<ReferencedSession, "projectPath" | "projectKey" | "temporaryWorkspacePath">): string {
  if (session.projectKey) return `key:${session.projectKey}`;
  return session.projectPath?.trim()
    ? `project:${canonicalProject(session.projectPath)}`
    : `temporary:${canonicalProject(session.temporaryWorkspacePath)}`;
}

/** 旧会话可能只保存变更前的主目录。原项目持有主根，副根仅在归属唯一时可用于解析。 */
async function localProjectRoots(host: HostProcess, path: string): Promise<Set<string>> {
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
    if (!group.projectKey) owners.set(canonicalProject(group.primaryPath), group);
  }
  const owner = owners.get(path);
  if (!owner || owner.projectKey) return new Set();
  return new Set(owner.roots.map(root => canonicalProject(root.path)).filter(key => owners.get(key) === owner));
}

/**
 * Resolves every session link in one prompt into an attachment record. Skipped
 * references stay plain text in the message: the current conversation is never
 * referenced, and another project's transcript is not this turn's context.
 */
export async function resolveSessionReferences({
  host,
  logger,
  sessionId,
  projectPath,
  projectKey,
  temporaryWorkspacePath,
  content,
}: {
  host: HostProcess;
  logger: Pick<Logger, "app">;
  sessionId: string;
  projectPath?: string;
  projectKey?: string;
  temporaryWorkspacePath?: string;
  content: string;
}): Promise<MessageAttachment[]> {
  const ids = parseSessionLinks(content).filter((id) => id !== sessionId);
  if (!ids.length) return [];
  const attachments: MessageAttachment[] = [];
  const current = referenceScope({ projectPath, projectKey, temporaryWorkspacePath });
  let roots: Set<string> | undefined;
  for (const id of ids) {
    try {
      const result = await host.call<{ session?: ReferencedSession }>("session.get", {
        id,
        messageLimit: SESSION_REFERENCE_MESSAGE_LIMIT,
        contentLimit: SESSION_REFERENCE_CONTENT_LIMIT,
      });
      const referenced = result.session;
      if (!referenced) {
        logger.app("session", "warn", "session reference not found", {
          sessionId,
          data: id,
        });
        continue;
      }
      let sameProject = referenceScope(referenced) === current;
      if (!sameProject && !projectKey && !referenced.projectKey && projectPath && referenced.projectPath &&
          !projectPath.startsWith("remote-project:") && !referenced.projectPath.startsWith("remote-project:")) {
        roots ??= await localProjectRoots(host, canonicalProject(projectPath));
        sameProject = roots.has(canonicalProject(referenced.projectPath));
      }
      if (!sameProject) {
        logger.app("session", "warn", "session reference outside this project was skipped", {
          sessionId,
          data: id,
        });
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
