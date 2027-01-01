// 预览可能在禁止持久存储的插件沙箱里运行；保留最近阅读位置，不持久化文件内容。
const recent = new Map<string, number>();
const storageKey = 'ck-document-positions';
try {
  const saved = JSON.parse(localStorage.getItem(storageKey) ?? '[]');
  if (Array.isArray(saved)) for (const item of saved.slice(-100)) {
    if (Array.isArray(item) && typeof item[0] === 'string' && Number.isFinite(item[1])) recent.set(item[0], item[1]);
  }
} catch { /* 沙箱或旧数据不可用，使用本次视图的记录。 */ }

export function position(key: string, value?: number) {
  if (value === undefined) return recent.get(key) ?? 0;
  recent.delete(key);
  if (recent.size >= 100) recent.delete(recent.keys().next().value!);
  recent.set(key, value);
  try { localStorage.setItem(storageKey, JSON.stringify([...recent])); }
  catch { /* 当前视图仍可恢复。 */ }
  return value;
}
