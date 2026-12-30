import { startupEnvironment } from './control.mjs';

function emit(values) {
  for (const [key, value] of Object.entries(values)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== 'string' || value.includes('\0')) continue;
    process.stdout.write(`${key}=${value}\0`);
  }
}

try {
  emit(await startupEnvironment());
} catch (error) {
  // 配置损坏或初始化失败只记录到日志，仍用安全默认启动助手；损坏文件不覆盖。
  console.error(`[cloud-env] 环境初始化失败，改用安全默认值：${error instanceof Error ? error.message : '未知错误'}`);
  emit({
    PATH: '/data/env/bin:/data/env/node/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    TZ: process.env.TZ || 'Asia/Shanghai',
  });
}
