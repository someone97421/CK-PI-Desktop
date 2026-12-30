FROM node:24-bookworm-slim
WORKDIR /opt/cloud
# Playwright 官方 Chromium 沙箱配置，仅供 Cloud 实例创建用户命名空间。
RUN node --use-env-proxy --input-type=module -e 'import {writeFileSync} from "node:fs"; import {createHash} from "node:crypto"; const raw=Buffer.from(await (await fetch("https://raw.githubusercontent.com/microsoft/playwright/v1.56.1/utils/docker/seccomp_profile.json")).arrayBuffer()); if(createHash("sha256").update(raw).digest("hex")!=="cc3e61cabda6bbc1e53e54d27ba4d55a9d3be829b6dd1a596f4a7b31b1cc7849") throw Error("沙箱配置校验失败"); writeFileSync("chromium-seccomp.json",raw)'
COPY *.mjs ./
COPY public/ public/
EXPOSE 8787
CMD ["node", "server.mjs"]
