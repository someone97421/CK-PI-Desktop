const { execFileSync } = require('node:child_process');
const { readdirSync, existsSync } = require('node:fs');
const { join, delimiter } = require('node:path');

function findBlender() {
  const env = process.env;
  const candidates = [env.BLENDER_EXE, ...env.PATH.split(delimiter).filter(Boolean)
    .map(dir => join(dir.replace(/^"|"$/g, ''), 'blender.exe'))];
  for (const base of [env.ProgramFiles, env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Programs')]) {
    if (!base) continue;
    const folder = join(base, 'Blender Foundation');
    if (existsSync(folder)) {
      const versions = readdirSync(folder).filter(name => /^Blender \d/i.test(name));
      versions.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
      for (const name of versions) candidates.push(join(folder, name, 'blender.exe'));
    }
  }
  if (env['ProgramFiles(x86)']) candidates.push(join(env['ProgramFiles(x86)'], 'Steam/steamapps/common/Blender/blender.exe'));
  const found = candidates.find(file => file && existsSync(file));
  if (found) return found;
  // 自定义安装目录以安装程序登记的路径为准；使用 UTF-8 保留中文目录名。
  const query = `
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    $key = 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion'
    foreach ($root in 'HKCU:', 'HKLM:') {
      (Get-ItemProperty "$root\\$key\\App Paths\\blender.exe" -ErrorAction SilentlyContinue).'(default)'
      Get-ItemProperty "$root\\$key\\Uninstall\\*" -ErrorAction SilentlyContinue |
        Where-Object { $_.DisplayName -match '^Blender( |$)' -and $_.InstallLocation } |
        Sort-Object DisplayVersion -Descending | ForEach-Object { Join-Path $_.InstallLocation 'blender.exe' }
    }
    exit 0`;
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', query],
    { windowsHide: true, encoding: 'utf8', timeout: 5000 }).split(/\r?\n/).find(file => file && existsSync(file));
}

module.exports = { findBlender };
