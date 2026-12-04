import type { HostProcess } from "./host-process";

type Host = Pick<HostProcess, "call">;
type ReadEntry = { path: string; startLine?: number; endLine?: number };
type EditEntry = { path: string; expectedVersion: string; oldText: string; newText: string };
type Located = { identity: string; path: string };
type Snapshot = Located & { text: string; version: string };
const parallelism = 4;

async function parallel<T, U>(items: readonly T[], fn: (item: T, index: number) => Promise<U>) {
  const results = new Array<U>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(items.length, parallelism) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  }));
  return results;
}

function invalid(): never {
  throw Object.assign(new Error("文件条目或行范围无效"), { code: "INVALID_PARAMS" });
}
function batch<T>(value: unknown, parse: (raw: Record<string, unknown>, path: string) => T): T[] {
  if (!Array.isArray(value) || !value.length || value.length > 16) return invalid();
  return value.map(raw => {
    if (!raw || typeof raw !== "object" || typeof raw.path !== "string" || !raw.path.length || [...raw.path].length > 1024) return invalid();
    return parse(raw, raw.path);
  });
}
function line(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : invalid();
}
const messages = {
  CONFLICT: "文件版本或指向已变动，或另一次写入正在进行；请重新读取。",
  TEXT_NOT_FOUND: "未找到原文；该文件的整组替换均未写入。",
  TEXT_AMBIGUOUS: "原文匹配多处；请扩大匹配片段。该文件未写入。",
  INVALID_ARGUMENT: "项目 ID、相对路径或替换参数无效。",
  FORBIDDEN: "不允许访问此项目路径。", NOT_FOUND: "项目或文件不存在。",
  INVALID_ENCODING: "仅支持 UTF-8 文本文件。", TOO_LARGE: "文件超出大小限制。",
  INVALID_PARAMS: "文件参数或行范围无效。", UNSUPPORTED: "不支持此文件或文件系统。",
  INTERNAL: "宿主未能完成文件操作。",
};
function failure(cause: unknown) {
  const error = cause as { data?: { errorCode?: string }; errorCode?: string; code?: string } | undefined;
  const key = error?.data?.errorCode ?? error?.errorCode ?? error?.code;
  const code = key && Object.hasOwn(messages, key) ? key as keyof typeof messages : "INTERNAL";
  return { ok: false as const, code: code === "TEXT_NOT_FOUND" || code === "TEXT_AMBIGUOUS" ? "CONFLICT" : code, message: messages[code] };
}

function windowOf(text: string, entry: ReadEntry, budget: number) {
  const start = entry.startLine ?? 1;
  const stop = entry.endLine ?? Infinity;
  if (stop < start) return invalid();
  const lines: string[] = [];
  let totalLines = 0, pos = 0, remaining = budget, partialLine = false;
  const newline = /\r\n|\n|\r/g;
  while (pos < text.length) {
    const match = newline.exec(text);
    const end = match?.index ?? text.length;
    ++totalLines;
    if (totalLines >= start && totalLines <= stop && lines.length < 100 && remaining > 0) {
      const prefix = `${totalLines}: `;
      const ending = match?.[0] ?? "";
      const space = remaining - prefix.length - ending.length;
      if (space < 1) remaining = 0;
      else {
        const body = text.slice(pos, Math.min(end, pos + space));
        partialLine = body.length < end - pos;
        const row = prefix + body + (partialLine ? "" : ending);
        lines.push(row);
        remaining = partialLine ? 0 : remaining - row.length;
      }
    }
    pos = match ? newline.lastIndex : text.length;
  }
  if (totalLines && start > totalLines) return invalid();
  const last = start + lines.length - 1;
  return { content: lines.join(""), totalLines, startLine: lines.length ? start : null, endLine: lines.length ? last : null,
    truncated: partialLine || last < Math.min(totalLines, stop), partialLine,
    nextStartLine: last < totalLines ? last + 1 : null };
}

export async function readProjectFiles(host: Host, projectId: string, value: unknown) {
  const entries = batch(value, (r, path): ReadEntry => ({ path, startLine: line(r.startLine), endLine: line(r.endLine) }));
  const results = await parallel(entries, async entry => {
    try {
      const file = await host.call<Snapshot>("connector.projectFile", { projectId, action: "snapshot", path: entry.path });
      return { path: entry.path, ok: true, version: file.version, ...windowOf(file.text, entry, Math.min(8192, Math.floor(32768 / entries.length))) };
    } catch (err) { return { path: entry.path, ...failure(err) }; }
  });
  return { projectId, results };
}

const excerpt = (s: string) => s.length > 120 ? `${s.slice(0, 119)}…` : s;
export async function editProjectFiles(host: Host, projectId: string, value: unknown) {
  const entries = batch(value, (r, path): EditEntry => {
    if (typeof r.expectedVersion !== "string" || !/^[a-f0-9]{64}$/.test(r.expectedVersion) ||
        typeof r.oldText !== "string" || !r.oldText.length || [...r.oldText].length > 8192 ||
        typeof r.newText !== "string" || [...r.newText].length > 8192) return invalid();
    return { path, expectedVersion: r.expectedVersion, oldText: r.oldText, newText: r.newText };
  });
  // Resolve each spelling once. Build groups only after discovery, in caller order.
  const paths = [...new Set(entries.map(e => e.path))];
  type Location = { ok: true; identity: string } | ReturnType<typeof failure>;
  const locations = new Map<string, Location>(await parallel(paths, async path => {
    try {
      const file = await host.call<Located>("connector.projectFile", { projectId, action: "snapshot", path, identityOnly: true });
      return [path, { ok: true as const, identity: file.identity }] as const;
    } catch (err) { return [path, failure(err)] as const; }
  }));
  const groups = new Map<string, number[]>();
  type Result = { path: string; entryIndexes: number[] } & (ReturnType<typeof failure> | { ok: true; version: string; diff: string });
  const results: Result[] = [];
  entries.forEach((entry, index) => {
    const loc = locations.get(entry.path)!;
    if (!loc.ok) { results.push({ path: entry.path, entryIndexes: [index], ...loc }); return; }
    const group = groups.get(loc.identity);
    if (group) group.push(index); else groups.set(loc.identity, [index]);
  });
  results.push(...await parallel([...groups], async ([identity, indexes]): Promise<Result> => {
    const first = entries[indexes[0]];
    const base = { path: first.path, entryIndexes: indexes };
    if (indexes.some(i => entries[i].expectedVersion !== first.expectedVersion)) {
      return { ...base, ...failure({ code: "CONFLICT" }) };
    }
    try {
      const replacements = indexes.map(i => { const { path, oldText, newText } = entries[i]; return { path, oldText, newText }; });
      const { version, numbers } = await host.call<{version: string; numbers: number[]}>("connector.projectFile", {
        projectId, path: first.path, action: "replace", identity, expectedVersion: first.expectedVersion, replacements,
      });
      const diff = replacements.map(({oldText, newText}, i) => `@@ ${numbers[i]} @@\n-${excerpt(oldText)}\n+${excerpt(newText)}`).join("\n");
      return { ...base, ok: true, version, diff };
    } catch (err) { return { ...base, ...failure(err) }; }
  }));
  results.sort((a, b) => a.entryIndexes[0] - b.entryIndexes[0]);
  return { projectId, results };
}
