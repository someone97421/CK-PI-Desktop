# syntax=docker/dockerfile:1.20
# 从仓库根目录构建；两个架构分别使用目标平台的 Node、Rust 和 Electron。
FROM node:24-bookworm-slim AS node-base
FROM rust:1.96-bookworm AS toolchain
COPY --from=node-base /usr/local/ /usr/local/
RUN apt-get update && apt-get install -y --no-install-recommends \
    cmake libssl-dev pkg-config python3 && rm -rf /var/lib/apt/lists/*
WORKDIR /src

# Browse 使用独立 Cargo 环境，只有固定源码版本或工具链变化才重新编译。
FROM toolchain AS browse
COPY scripts/prepare-builtin-browse.mjs scripts/builtin-browse-source.json scripts/
RUN node --input-type=module -e 'import { prepareBuiltinBrowse } from "./scripts/prepare-builtin-browse.mjs"; await prepareBuiltinBrowse(process.cwd())'

FROM toolchain AS build
COPY package.json ./
RUN npm install -g "$(node -p 'require("./package.json").packageManager.split("+")[0]')"
COPY --parents pnpm-lock.yaml pnpm-workspace.yaml patches/ apps/*/package.json packages/*/package.json \
    plugins/lan-remote-control/package.json scripts/ensure-electron.mjs ./
# 不传宿主 .npmrc，只保留仓库需要的安装选项。
RUN printf '%s\n' shamefully-hoist=true strict-peer-dependencies=false auto-install-peers=true > .npmrc \
    && pnpm install --frozen-lockfile
COPY --parents Cargo.toml Cargo.lock crates/host-core/Cargo.toml ./
RUN cargo fetch --locked --target "$(rustc -vV | awk '/^host:/ {print $2}')"
COPY . .
COPY --from=browse /src/apps/desktop/resources/browse/ apps/desktop/resources/browse/
RUN CK_CLOUD_BUILD=1 node docker/agent/cloud-overlay/apply.mjs
ARG THIS_IS_A_AGENT_BUILD_TIME
RUN --mount=type=cache,target=/src/target,sharing=locked \
    --mount=type=cache,target=/root/.cache/electron,sharing=locked \
    --mount=type=cache,target=/root/.cache/electron-builder,sharing=locked \
    export THIS_IS_A_AGENT_BUILD_TIME="${THIS_IS_A_AGENT_BUILD_TIME:-$(date -u +%FT%TZ)}" \
    && electron_dist="$(cd apps/desktop && node -p 'require("node:path").dirname(require("electron"))')" \
    && THIS_IS_A_AGENT_ELECTRON_DIST="$electron_dist" THIS_IS_A_AGENT_OUTPUT_DIR=/pack pnpm run pack \
    && mv /pack/*/linux*-unpacked /agent \
    && test -x /agent/this-is-a-agent \
    && test -x /agent/resources/bin/pi-desktop-host-core \
    && test -x /agent/resources/browse/browse \
    && node -e 'for (const f of process.argv.slice(1)) { const fs = require("node:fs"), b = Buffer.alloc(20); fs.readSync(fs.openSync(f,"r"), b); if (b.readUInt16LE(18) !== { x64:62, arm64:183 }[process.arch]) throw Error("Linux 架构不匹配："+f); }' /agent/this-is-a-agent /agent/resources/bin/pi-desktop-host-core /agent/resources/browse/browse \
    && test -x "/agent/resources/plugins/cc.fee.pi-terminal/bin/linux-$(node -p process.arch)/fancy-pty-helper" \
    && find /agent -exec touch -h -d @0 {} +

FROM node-base AS runtime
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    rm -f /etc/apt/apt.conf.d/docker-clean \
    && apt-get -o Acquire::Retries=5 update && DEBIAN_FRONTEND=noninteractive apt-get -o Acquire::Retries=5 install -y --no-install-recommends \
    ca-certificates git curl python3 python3-pip python3-venv python-is-python3 ripgrep procps tini xvfb tzdata \
    ffmpeg wget jq zip unzip p7zip-full sqlite3 \
    fonts-noto-cjk fonts-noto-color-emoji fonts-liberation \
    libasound2 libgbm1 libgtk-3-0 libnss3 libxss1 libxtst6 libsecret-1-0 \
    && rm -rf /var/lib/apt/lists/* \
    && python3 -m venv /opt/uv && /opt/uv/bin/pip install --no-cache-dir uv \
    && ln -s /opt/uv/bin/uv /usr/local/bin/uv && ln -s /opt/uv/bin/uvx /usr/local/bin/uvx
# 稳定的大文件独立成层；未列出的资源随应用一起复制，避免新资源漏包。
COPY --link --from=build --exclude=resources /agent/ /opt/agent/
COPY --link --from=build /agent/resources/browse/ /opt/agent/resources/browse/
COPY --link --from=build /agent/resources/bin/ /opt/agent/resources/bin/
COPY --link --from=build /agent/resources/plugins/ /opt/agent/resources/plugins/
COPY --link --from=build /agent/resources/models.dev/ /opt/agent/resources/models.dev/
COPY --link --from=build /agent/resources/agent-runtime/ /opt/agent/resources/agent-runtime/
COPY --link --from=build --exclude=browse --exclude=bin --exclude=plugins --exclude=models.dev --exclude=agent-runtime \
    /agent/resources/ /opt/agent/resources/
COPY --chmod=755 docker/agent/entrypoint.sh /usr/local/bin/agent-entrypoint
COPY --chmod=644 docker/agent/environment/control.mjs /opt/cloud/control.mjs
COPY --chmod=644 docker/agent/environment/startup.mjs /opt/cloud/startup.mjs
COPY --chmod=644 docker/agent/environment/build-deps.py /opt/cloud/build-deps.py
COPY --chmod=755 docker/agent/environment/node /opt/ck-tools/bin/node
COPY --chmod=644 docker/agent/environment/resolve.mjs /opt/ck-tools/resolve.mjs
COPY --chmod=644 docker/agent/environment/profile.sh /etc/profile.d/zz-cloud-env.sh
COPY docker/agent/cloud-overlay/files/service/ /opt/cloud/files/
ENV HOME=/data/home XDG_CONFIG_HOME=/data/home/.config \
    PI_DESKTOP_DATA_DIR=/data/home/.pi-desktop LANG=C.UTF-8 SHELL=/bin/bash \
    PI_DESKTOP_SEED_WORKSPACE=/data/workspace \
    PI_DESKTOP_RESUME_SCHEDULE=1 \
    NPM_CONFIG_PREFIX=/data/env/node NPM_CONFIG_CACHE=/data/cache/npm \
    PIP_CACHE_DIR=/data/cache/pip UV_CACHE_DIR=/data/cache/uv
RUN chmod 4755 /opt/agent/chrome-sandbox \
    && chmod 755 /opt/cloud /opt/cloud/files \
    && usermod -d "$HOME" node \
    && install -d -o node -g node /data "$HOME" /data/workspace /data/uploads /data/downloads /data/outputs \
        "$HOME/Downloads" /data/env /data/env/bin /data/env/node /data/env/node/bin /data/cache /data/cache/npm /data/cache/pip /data/cache/uv
USER node
WORKDIR /data/workspace
VOLUME ["/data"]
EXPOSE 7878
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/agent-entrypoint"]
CMD ["/opt/agent/this-is-a-agent"]
