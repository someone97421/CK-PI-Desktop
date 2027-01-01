# 需要内置 Dockerfile 1.20+ 的 BuildKit（COPY --parents）。
# 从仓库根构建。两个平台各用本机工具链，发布同一版本时传入相同的 THIS_IS_A_AGENT_BUILD_TIME。
FROM node:24-bookworm-slim AS node-base
FROM rust:1.96-bookworm AS manifests
COPY --from=node-base /usr/local/ /usr/local/
WORKDIR /src
COPY package.json ./
RUN npm install -g "$(node -p 'require("./package.json").packageManager.split("+")[0]')"
COPY --parents pnpm-lock.yaml pnpm-workspace.yaml patches/ apps/*/package.json packages/*/package.json \
    plugins/lan-remote-control/package.json ./

# 保留 pnpm 虚拟仓库和各包的相对链接，不能只取根 node_modules 或带入桌面开发依赖。
FROM manifests AS production-deps
RUN pnpm --filter '@pi-desktop/host-runtime...' --filter '@pi-desktop/plugin-sdk' \
    --filter '@local/lan-remote-control' install --prod --frozen-lockfile --ignore-scripts

FROM manifests AS build
RUN apt-get update && apt-get install -y --no-install-recommends \
    cmake libssl-dev pkg-config python3 && rm -rf /var/lib/apt/lists/*
# Renderer 需要桌面构建工具，不运行安装 Electron 和重编原生模块的 postinstall。
RUN pnpm install --frozen-lockfile --ignore-scripts
COPY --parents Cargo.toml Cargo.lock crates/host-core/Cargo.toml ./
RUN cargo fetch --locked --target "$(rustc -vV | awk '/^host:/ {print $2}')"
COPY . .
ARG THIS_IS_A_AGENT_BUILD_TIME
ARG TARGETARCH
# 按已冻结并安装的依赖运行；pnpm 默认的运行前重装会重新执行桌面 postinstall。
ENV pnpm_config_verify_deps_before_run=false
RUN --mount=type=cache,id=headless-host-${TARGETARCH},target=/src/target,sharing=locked \
    export THIS_IS_A_AGENT_BUILD_TIME="${THIS_IS_A_AGENT_BUILD_TIME:-$(date -u +%FT%TZ)}" \
    && pnpm run build:host \
    && install -D target/release/pi-desktop-host-core /app/bin/pi-desktop-host-core \
    && pnpm -C apps/desktop run bundle:runtime \
    && node apps/cloud-server/renderer/build.mjs /app/renderer

# 仅随包带入无头入口实际加载的桌面 TS/JSON，保留原路径；插件子进程有独立入口。
RUN node --input-type=module <<'JS'
import { cpSync, existsSync, globSync } from 'node:fs';
import { BUILTIN_PLUGIN_SOURCES, prepareBuiltinPlugins } from './scripts/prepare-builtin-plugins.mjs';
const sources = BUILTIN_PLUGIN_SOURCES.filter(({ directory }) => existsSync(`plugins/${directory}/manifest.json`));
await prepareBuiltinPlugins(process.cwd(), undefined, sources);
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
const files = new Set();
registerHooks({ resolve(id, context, next) {
  const result = next(id, context);
  if (result.url.startsWith('file:///src/apps/desktop/') && !result.url.includes('/node_modules/')) {
    files.add(fileURLToPath(result.url));
  }
  return result;
} });
for (const path of globSync('apps/cloud-server/**/*.mjs', { exclude: ['**/renderer/**', '**/*.test.mjs'] })) {
  await import(`./${path}`);
}
for (const path of files) cpSync(path, path.replace('/src/', '/app/'));
JS
RUN cp -a --parents app-branding.json LICENSE apps/cloud-server apps/desktop/package.json \
    apps/desktop/electron/main/plugin-host-process.mjs apps/desktop/electron/main/experts/plugin-expert-host.mjs \
    apps/desktop/resources plugins/lan-remote-control docker/agent/cloud-overlay/files/service docker/agent/environment \
    packages/agent-runtime/dist-bundle /app/ \
    && rm -rf /app/apps/cloud-server/renderer /app/plugins/lan-remote-control/node_modules \
    && chmod -R a+rX /app/packages/agent-runtime/dist-bundle /app/apps/desktop/resources/plugins \
    && mkdir -p /app/node_modules/@pi-desktop \
    && for pkg in host-runtime agent-host agent-runtime shared plugin-sdk i18n; do \
        ln -s "../../packages/$pkg" "/app/node_modules/@pi-desktop/$pkg" || exit 1; \
        cp -a --parents packages/$pkg/package.json packages/$pkg/dist /app/ || exit 1; done \
    && find /app/packages -type f \( -name '*.map' -o -name '*.d.ts' -o -name '*.tsbuildinfo' \) -delete \
    && cd /app/apps/desktop/resources/plugins/cc.fee.pi-terminal/bin \
    && find . -mindepth 1 -maxdepth 1 ! -name "linux-$(node -p process.arch)" -exec rm -rf {} +

FROM node-base AS runtime
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    chromium chromium-sandbox fonts-noto-cjk fonts-noto-color-emoji fonts-liberation \
    ca-certificates curl git openssh-client python3 python3-venv python-is-python3 ripgrep procps tini tzdata \
    && rm -rf /var/lib/apt/lists/*
RUN python3 -m venv /opt/uv && /opt/uv/bin/pip install --no-cache-dir uv \
    && ln -s /opt/uv/bin/uv /usr/local/bin/uv
COPY --parents --from=production-deps /src/./node_modules /src/./packages/*/node_modules \
    /src/./plugins/lan-remote-control/node_modules /opt/agent/
COPY --from=build /app/ /opt/agent/
COPY --chmod=755 docker/headless/entrypoint.sh /usr/local/bin/agent-entrypoint
COPY --chmod=644 docker/agent/environment/build-deps.py /opt/cloud/build-deps.py
COPY --chmod=755 docker/agent/environment/node /opt/ck-tools/bin/node
COPY --chmod=644 docker/agent/environment/resolve.mjs /opt/ck-tools/resolve.mjs
COPY --chmod=644 docker/agent/environment/profile.sh /etc/profile.d/zz-cloud-env.sh
ENV HOME=/data/home XDG_CONFIG_HOME=/data/home/.config \
    PI_DESKTOP_DATA_DIR=/data/home/.pi-desktop LANG=C.UTF-8 SHELL=/bin/bash \
    PI_DESKTOP_SEED_WORKSPACE=/data/workspace \
    NPM_CONFIG_PREFIX=/data/env/node NPM_CONFIG_CACHE=/data/cache/npm \
    PIP_CACHE_DIR=/data/cache/pip UV_CACHE_DIR=/data/cache/uv
RUN usermod -d "$HOME" node \
    && chmod 755 /opt/cloud \
    && install -d -o node -g node /data "$HOME" /data/workspace /data/projects /data/uploads /data/downloads /data/outputs \
        "$HOME/Downloads" /data/env /data/env/bin /data/env/node /data/env/node/bin /data/cache /data/cache/npm /data/cache/pip /data/cache/uv
USER node
WORKDIR /data/workspace
RUN set -ex; cd /opt/agent && node --input-type=module -e 'await import("./apps/cloud-server/server.mjs")' \
    && test -x bin/pi-desktop-host-core && test -s renderer/index.html && test -s packages/agent-runtime/dist-bundle/sidecar.js \
    && test -r /opt/cloud/build-deps.py && test -x /opt/ck-tools/bin/node && test -r /opt/ck-tools/resolve.mjs \
    && test -x "apps/desktop/resources/plugins/cc.fee.pi-terminal/bin/linux-$(node -p process.arch)/fancy-pty-helper"
VOLUME ["/data"]
EXPOSE 7878
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/agent-entrypoint"]
CMD ["/usr/local/bin/node", "/opt/agent/apps/cloud-server/server.mjs", "/data", "/opt/agent/bin/pi-desktop-host-core", "/opt/agent/renderer", "--managed"]
