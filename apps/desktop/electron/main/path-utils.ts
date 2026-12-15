/** 将 Windows 扩展路径转为系统外壳可打开的普通路径。 */
export function stripWinLongPrefix(path: string): string {
  if (process.platform !== "win32") return path;
  if (/^[\\/]{2}\?[\\/]UNC[\\/]/i.test(path)) {
    return "\\\\" + path.slice(8).replaceAll("/", "\\");
  }
  // Matches `\\?\X:\...` (verbatim drive-letter paths).
  if (
    path.startsWith("\\\\?\\") &&
    path.length >= 7 &&
    path[5] === ":" &&
    path[6] === "\\"
  ) {
    return path.slice(4);
  }
  // Matches `//?/X:/...` (forward-slash variant from DB normalization).
  if (path.startsWith("//?/") && path.length >= 7 && path[5] === ":" && path[6] === "/") {
    return path.slice(4);
  }
  return path;
}
