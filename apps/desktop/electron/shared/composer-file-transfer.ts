// 只约束一次内存传输或普通导入，不限制本地路径引用的文件大小。
export const MAX_FILE_BYTES = 100_000_000;
export const MAX_TOTAL_BYTES = 128 * 1024 * 1024;
export const MAX_FILES = 20;
export const PASTE_CHUNK_BYTES = 8 * 1024 * 1024;

// 不进入通用 IPC 通道表。只有 preload 从原生 File 解析路径后才可申请选择令牌。
export const NATIVE_DROP_SELECTION = "composer:native-drop-selection";

export function composerTransferFits(size: number, used: number, budget = MAX_TOTAL_BYTES) {
  return size <= MAX_FILE_BYTES && used + size <= budget;
}
