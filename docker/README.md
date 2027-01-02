# 这是一个助手 · Cloud

单台 Linux Docker 主机，一个管理中心，多个独立助手。只在镜像构建副本接入 Cloud 功能，不改桌面安装包、用户目录或远控插件发布包。首版边界见 [F010](../docs/CLOUD-DECISIONS.md)。

## NAS / Linux 全新部署（Docker Hub）

主机需有 Docker 和 Compose，支持非特权用户命名空间和 Chromium 沙箱。默认使用命名卷，只需把 `compose.hub.yaml` 放入空目录，在同目录新建 `.env`，无需源码。替换发布者账号、密码和域名：

```dotenv
DOCKERHUB_USERNAME=发布者的DockerHub账号
CLOUD_VERSION=latest
CLOUD_PASSWORD='替换为初始管理员密码'
CLOUD_ORIGIN=https://cloud.example.com
CLOUD_BIND=127.0.0.1:8787
```

将 `cloud.example.com` 和 `*.cloud.example.com` 都指向同一个 HTTPS 反代，证书覆盖二者。示例由同机反代转发到 `127.0.0.1:8787`；若反代在其他主机，改用其可达的 NAS 内网地址。保留原始 Host（含非默认端口）、路径、查询参数和 WebSocket 升级，不缓存助手子域的鉴权响应。`CLOUD_ORIGIN` 填管理中心完整访问源，不含路径。

如需指定宿主机目录，首次启动前另取 `compose.bind.yaml`，在 `.env` 设置 `CLOUD_DATA_ROOT`（见下文）。每条命令都在 `-f compose.hub.yaml` 后追加 `-f compose.bind.yaml`。

在该目录先拉取两张镜像，再只启动管理中心。不要带 `--profile pull` 执行 `up`。启动后访问 `CLOUD_ORIGIN` 登录。

```bash
docker compose -f compose.hub.yaml --profile pull pull
docker compose -f compose.hub.yaml up -d manager
```

跟随 `latest` 更新时重跑以上两条命令，并确认既有助手容器已使用新镜像，必要时重建容器，保留数据卷。固定版本或回滚时，先把 `CLOUD_VERSION` 改为两张镜像都已发布的目标固定标签，再重跑。回滚镜像不会回滚数据，旧版不兼容时需恢复对应备份。

## 发布镜像（维护者）

在 Docker Hub 准备 `ck-agent`、`ck-agent-manager`，在 GitHub 仓库的 Actions 设置保存变量 `DOCKERHUB_USERNAME` 和密钥 `DOCKERHUB_TOKEN`（读写）。NAS 只拉取公开镜像时不需要令牌；私有镜像在 NAS 上单独用只读账号 `docker login`，不要复制发布凭据。

`Cloud 镜像发布` 在正式 Release 发布或手动选择 `latest`（默认）、`headless` 时，同步更新无头版 `latest`、`headless` 和 `headless-sha-提交前9位`。`promote-headless` 只核验已发布的无头镜像并同步至 `latest`，不重新构建。预发布和 `preview` 仍发布旧版，`build-only` 仅构建旧版。用仓库默认 `GITHUB_TOKEN` 创建的 Release 不会触发发布，需手动选择对应标签运行。两张镜像和两种 Linux 架构共享一次北京时间版本 `YYYYMMDD-HHMMSS`，要锁定某次构建请用时间标签。

Actions 保留四份单架构 OCI 归档及 SHA-256 校验文件 7 天。发布失败时在原运行单独重跑发布作业，无需重编。需要离线试用时，下载对应架构的两份产物并解压，在同一目录执行 `sha256sum -c ./*.tar.sha256`。用 `skopeo copy oci-archive:ck-agent-amd64.tar docker-daemon:local/ck-agent:版本号` 导入，管理中心将两处 `ck-agent` 换成 `ck-agent-manager`，ARM64 将 `amd64` 换成 `arm64`。在 `.env` 设 `DOCKERHUB_USERNAME=local`、`CLOUD_VERSION=版本号`，跳过拉取，运行 `docker compose -f compose.hub.yaml up -d --pull never manager`。

## 本机试用

在仓库根运行，先将 `CLOUD_PASSWORD` 设为初始管理员密码。不要将真实密码写入仓库。

```bash
read -rs CLOUD_PASSWORD && export CLOUD_PASSWORD
docker compose -f docker/compose.yaml --profile build build
docker compose -f docker/compose.yaml up -d manager
```

本机使用固定的 `:local` 标签，更新时重跑构建和启动命令。用支持 `*.localhost` 的浏览器访问 `http://localhost:8787`，不要改成 IP。

## 可选：宿主机目录映射

仅限全新部署。将 `CLOUD_DATA_ROOT` 设为宿主机绝对路径，先在其下建好 `manager`、`instances`。本机源码部署可将该变量和 `CLOUD_PASSWORD` 写入仓库外的 `CloudAgent.env`，后续启动、升级和停止都带上相同的两个 Compose 文件和环境文件：

```bash
docker compose --env-file /数据根目录/CloudAgent.env -f docker/compose.yaml -f docker/compose.bind.yaml up -d --no-build manager
```

此模式用本地驱动的 bind 卷，`manager/` 存平台数据，`instances/<实例 ID>/` 对应助手的 `/data`，其中 `workspace/` 为默认工作区、`projects/` 为新项目目录。宿主机和容器的读写、删除实时互通。管理员销毁实例会一并删除该实例的宿主机数据目录。不要在已有部署上直接切换卷模式或变更根目录；挂载磁盘后再启动 Docker。首次启用前请确认没有同名旧卷。

## 登录与实例管理

默认账号 `admin`。在「实例」创建助手，等待状态变成「运行中」后进入。左上或页面中的返回入口可回管理中心。给别人使用时，先创建平台账号，再创建或转移实例。**转移会把整个工作区、会话、模型配置和已登录浏览器一并交接**，不等同于复制空白环境。

- `CLOUD_ADMIN`、`CLOUD_PASSWORD` 只在管理数据卷首次初始化时写入。修改现有账号使用管理面板；Compose 再次执行仍需提供 `CLOUD_PASSWORD`。
- 管理中心持有 Docker socket，必须视作宿主机管理服务。不要将 socket 或个人桌面数据挂给助手。每个实例有独立网络、独立卷，内部 `7878`、`7879` 不映射到宿主机。只给受信任用户分配可执行命令的环境。
- 代理以实例为单位，浏览器和模型可分别覆盖默认线路。线路检测借助可用的运行中实例；默认向 ipify 请求出口地址，可用 `CK_CLOUD_PROBE_URL` 指定自己的纯文本 IP 或 JSON `{"ip":"…"}` 服务。代理地址中的 `localhost` 指助手自身。拥有终端权限的用户可读取注入本实例的凭据，不要向其分配不可共享的凭据。
- `manager-data` 持久化平台身份、实例映射和线路，`ck-data-<实例 ID>` 保存各自的 `/data`。备份时两部分都要保留。管理中心重启需要重新登录，不会停止独立容器；`compose down` 也不停止这些实例。请先在面板处理实例，不要直接清理卷。
- 更新或回滚后，实例「重启」沿用原镜像；空闲时「移除容器」再「启动」才会使用当前镜像和原数据卷。**销毁数据不可撤销。**

## 休眠和云 MCP

管理中心常驻，不新增容器或宿主机端口。旧实例默认永不休眠，新实例默认空闲 30 分钟。实例卡片的「自动休眠」可调整时长或关闭。

- **休眠**停止容器并保留卷，不保留内存、未保存的页面现场或独立进程。重新从管理中心进入助手或文件、调用业务工具时自动启动。**停止**则必须手动启动。仅挂着网页、MCP 心跳或查询工具列表不续期。
- 有运行或排队的任务、后台命令、活跃文件传输、存活的终端会话等，或探测失败时不休眠。自行启动的守护进程、第三方插件后台循环不一定能被探测；需要长期在线的实例请选择「永不」。
- 管理中心每 15 秒检查一次，按定时任务或 Goal 的最早到期时间提前约 2 分钟启动，3 分钟内有任务就不休眠。管理中心停机期间不能唤醒；定时任务迟到超过原有 90 秒窗口不补跑。小时任务保留原定时间，不因冷启动顺延一小时。
- 「云 MCP」默认关闭。启用后复制卡片上的固定地址 `https://mcp-<实例站点标识>.<管理域名>/mcp`，用创建的 Key 作为 Bearer 凭据。HTTPS 部署还可开启 `/mcp/oauth`，用实例所属用户的平台账号授权。反代保留该子域、Authorization、Mcp-Session-Id 和事件流，超时应覆盖冷启动。无需打开实例内插件的 MCP 开关。
- 每份授权默认只读，可单独调整权限或撤销。`instance_status` 需要可读，`instance_wake`、`instance_sleep` 需要收发消息权限；均无参数，只作用于当前实例。转移所属用户会更换地址并清空云端授权。管理中心重启后客户端需重新初始化 MCP 会话，无需重建 Key。备份整个管理卷，包含凭据密文和 `mcp.key`，不要对外共享。

## 云端工作区与环境

- 新实例没有当前项目时，使用 `/data/workspace`。管理中心的「我的文件」和助手顶部的同名入口打开同一个面板；支持输入实例内的绝对路径。快捷目录包括工作区、`/data/uploads`、`/data/downloads`、`/data/outputs` 和 `/data/home`。旧版 `~/Downloads` 的内容保留原位。只有 `/data` 下的数据随卷保留。
- 「新建项目」只需输入名称，自动在「我的文件 → 我的项目」（`/data/projects`）下建独立目录。重名时目录追加 ` (1)`、` (2)`，不覆盖原文件。高级选项可更改保存位置、使用已有目录或从 Git 克隆。已有项目不迁移，改显示名不改目录名。
- 后续通过「编辑项目 → 添加文件夹」追加目录。选择器默认进入主目录，新建子文件夹后会自动勾选，确认选择并保存项目即可。也可以选择其他位置的已有目录作为附加目录，原文件不会被移动。取消编辑不会删除已手动创建的文件夹。
- 上传文件或文件夹到当前路径，重名文件自动编号；文件夹按文件逐个传输，不含空目录，中途取消不会回滚已完成的文件。可下载整个目录为 ZIP，或在「更多」中压缩、解压、复制路径。ZIP 不跟随目录内的软链接，不用于系统备份。传输不经过聊天附件；反代需允许预期的上传体积、响应时长和流式转发。
- 内置浏览器下载自动保存到 `/data/downloads`，在面板中查看近期进度和实际路径；重启后文件保留，进度记录不保留。通过助手网页发起的选文件、选项目目录和另存为，选择的是**服务器路径**。本机文件可先上传再选择。第三方程序自带的图形窗口不在接管范围内。
- 通用 Python 虚拟环境在 `/data/env/python`，使用 `python -m pip install` 或 `uv pip install`；项目可另设 `.venv`。Python 次版本不兼容时保留旧目录，改用 `python-主.次` 环境，按项目依赖清单重新安装。`npm install -g` 使用 `/data/env/node`，个人命令可放 `/data/env/bin`。容器仍以非 root 运行。
- 「环境诊断」查看实际工具版本、目录可写性、实例卷分类占用及所在磁盘可用空间，复制结果不含变量值。手动清理仅针对 `/data/cache` 内的 npm `_cacache`、pip 和 uv 缓存，安装依赖期间不要清理。时区和自定义变量在 `/data/cloud-env.json`，双方共管，最后保存生效，**手动重启后加载**；不要保存不能与实例使用者共享的凭据。

## 公共依赖（管理员）

办公与媒体环境可参考 [分类清单与迁移步骤](OFFICE-MEDIA.md)，或直接导入 [已验证的依赖版本锁](dependencies-office-media.json)。FFmpeg、FFprobe 需按说明单独部署。

1. 同步更新 Compose、管理中心和助手镜像。新实例自动只读挂载 `ck-cloud_shared-deps` 的 `public` 子目录；旧实例先等任务结束，再在管理中心选择 **移除容器**（保留数据）并启动一次，不能选销毁数据。仅重启旧容器不会添加挂载。映射宿主目录的部署也使用此独立命名卷。
2. 在「公共依赖 → 编辑构建清单」按行填 Python 依赖（如 `requests`、`rich==13.9.4`）和 npm 包（如 `tsx`、`@types/node@24`）。可多选上传 `requirements.txt`、`requirements.lock`、PEP 621 `pyproject.toml`、单项目 `uv.lock`、`package.json`（含 devDependencies）、v2/v3 `package-lock.json`。使用注册表命名依赖；本地路径、Git、工作区链接及项目构建脚本不作为公共依赖导入。不要上传凭据。
3. 每次构建都是完整新版本。临时容器只写本次暂存目录，使用助手镜像与 Docker 默认出网，不挂用户卷或 Docker socket。第三方包会执行安装和加载代码，只发布可信包。成功后查看清单、CLI 和构建日志再发布；修改版本或删除条目后重建即可更新或卸载。使用锁文件时同步更新或移除旧锁。导出的 `dependencies-*.json` 可重新上传，使用当前平台 Python 精确版本和 npm 锁重建。
4. 发布、回滚、取消发布均只在实例下次启动或唤醒时生效，不重启正在工作的实例。实例卡显示实际版本；「环境诊断」按默认环境列出公共包和同名私有包。项目 `.venv` 仍独立，默认 Python 环境通过 `.pth` 追加公共包。命令行 `node` 优先解析项目依赖、再查实例全局包和公共包；不改项目文件，打包器和自带解释器的工具仍按项目清单安装。CLI 优先使用实例私有命令。
5. 已发布的旧版本可能仍被占用，切换后再清理。离线备份前先等构建结束，`backup.py` 会额外备份一次公共卷；旧备份没有此卷时可正常恢复。架构、Python 次版本或 Node ABI 不符时不加载，需在目标机器重新构建并发布。

## 离线备份与迁移

适用于默认 `ck-cloud` Compose 项目。管理员在主机使用 Python 3 和 Docker CLI，源端、目标端都需已备好管理镜像。备份包含平台账号、线路、所有实例的完整数据卷及敏感凭据，不含镜像、宿主机反代或容器可写层。仅恢复可信备份，保存在仓库外。下述恢复命令创建普通命名卷；若要保留外置盘映射，请在停机后直接复制 `manager/` 和 `instances/`（保留权限与符号链接），在空白主机按映射模式部署。

以下命令以源码部署为例。Hub 部署使用命名卷时，另取 `backup.py`，在部署目录将下文的 `docker/backup.py`、`docker/compose.yaml` 分别换成 `backup.py`、`compose.hub.yaml`，并在运行脚本前导出 `CLOUD_MANAGER_IMAGE`（已拉取的完整管理镜像名，含标签）。

1. 先在管理中心停止全部实例，再运行 `docker compose -f docker/compose.yaml stop manager`。备份期间保持停机。
2. `python3 docker/backup.py backup /备份路径/新目录`。完成后将整个目录含 `sha256.json` 复制到目标主机。若只做备份，可重新启动原管理中心和实例。
3. 在目标主机准备好同版镜像和 Compose 环境变量，**首次启动前**运行 `python3 docker/backup.py restore /备份路径/新目录`。工具先校验清单及所有归档，不覆盖同名卷。恢复中断时新卷保留，需核对后处理。
4. `docker compose -f docker/compose.yaml up -d manager`，用原账号登录，逐个启动并检查实例。迁移时避免两端同时执行定时任务。跨架构时需重装平台相关依赖，站点登录可能需要重新验证。
