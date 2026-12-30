FROM node:24-bookworm-slim AS theme
WORKDIR /theme
COPY packages/shared/src/appearance.ts packages/shared/src/font-size.ts apps/desktop/shared/appearance-palette.ts apps/desktop/shared/font-stacks.ts ./
COPY apps/desktop/src/styles/tokens.css apps/desktop/src/styles/ui-kit.css apps/cloud-manager/desktop-theme.mjs ./
RUN node desktop-theme.mjs

FROM node:24-bookworm-slim
WORKDIR /opt/plugins/lan-remote-control
COPY plugins/lan-remote-control/package.json plugins/lan-remote-control/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY plugins/lan-remote-control/mcp/ mcp/
COPY plugins/lan-remote-control/server/http.cjs plugins/lan-remote-control/server/network.cjs server/
WORKDIR /opt/apps/cloud-manager
# Playwright 官方 Chromium 沙箱配置，仅供 Cloud 实例创建用户命名空间。
RUN node --use-env-proxy --input-type=module -e 'import {writeFileSync} from "node:fs"; import {createHash} from "node:crypto"; const raw=Buffer.from(await (await fetch("https://raw.githubusercontent.com/microsoft/playwright/v1.56.1/utils/docker/seccomp_profile.json")).arrayBuffer()); if(createHash("sha256").update(raw).digest("hex")!=="cc3e61cabda6bbc1e53e54d27ba4d55a9d3be829b6dd1a596f4a7b31b1cc7849") throw Error("沙箱配置校验失败"); writeFileSync("chromium-seccomp.json",raw)'
COPY apps/cloud-manager/*.mjs ./
COPY --from=theme /theme/desktop.css public/
COPY apps/desktop/src/assets/brand/logo-*.png public/
COPY apps/cloud-manager/public/ public/
EXPOSE 8787
CMD ["node", "server.mjs"]
