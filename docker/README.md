# 这是一个助手 · Cloud

单台 Linux Docker 主机，一个管理中心，多个独立助手。只在镜像构建副本接入 Cloud 功能，不改桌面安装包、用户目录或远控插件发布包。首版边界见 [F010](../docs/CLOUD-DECISIONS.md)。

## 本机试用

在仓库根运行，先将 `CLOUD_PASSWORD` 设为初始管理员密码。不要将真实密码写入仓库。

```bash
read -rs CLOUD_PASSWORD && export CLOUD_PASSWORD
docker compose -f docker/compose.yaml --profile build build
docker compose -f docker/compose.yaml up -d manager
```

本机使用固定的 `:local` 标签。全新部署需要将管理数据和工作区映射到宿主机时，先在仓库外创建 `CloudAgent.env`，写入 `CLOUD_DATA_ROOT`（宿主机绝对路径）和 `CLOUD_PASSWORD`，并在数据根目录下建好 `manager`、`instances`。后续启动、升级和停止都要带上相同的两个 Compose 文件和环境文件：

```bash
docker compose --env-file /数据根目录/CloudAgent.env -f docker/compose.yaml -f docker/compose.bind.yaml up -d --no-build manager
```

此模式用本地驱动的 bind 卷，`manager/` 存平台数据，`instances/<实例 ID>/` 对应助手的 `/data`，其中 `workspace/` 为默认工作区、`projects/` 为新项目目录。宿主机和容器的读写、删除实时互通。管理员销毁实例会一并删除该实例的宿主机数据目录。不要在已有部署上直接切换卷模式或变更根目录；挂载磁盘后再启动 Docker。首次启用前请确认没有同名旧卷。

使用 `http://localhost:8787` 登录（默认账号 `admin`），不要改成 IP。用支持 `*.localhost` 的浏览器。在「实例」创建助手，等待状态变成「运行中」后进入。左上或页面中的返回入口可回管理中心。给别人使用时，先创建平台账号，再创建或转移实例。**转移会把整个工作区、会话、模型配置和已登录浏览器一并交接**，不等同于复制空白环境。

- `CLOUD_ADMIN`、`CLOUD_PASSWORD` 只在管理数据卷首次初始化时写入。修改现有账号使用管理面板；Compose 再次执行仍需提供 `CLOUD_PASSWORD`。
- `CLOUD_ORIGIN` 是管理中心的完整访问源，不含路径；`CLOUD_BIND` 默认 `127.0.0.1:8787`。服务器部署时让管理域名和它的一级泛域名都指向同一个 HTTPS 反代，证书覆盖二者，保留原始 Host（含非默认端口）、路径、查询参数和 WebSocket 升级。不要对助手子域缓存鉴权响应。
- 管理中心持有 Docker socket，必须视作宿主机管理服务。不要将 socket 或个人桌面数据挂给助手。每个实例有独立网络、独立卷，内部 `7878`、`7879` 不映射到宿主机；主机需支持非特权用户命名空间和 Chromium 沙箱。只给受信任用户分配可执行命令的环境。
- 代理以实例为单位，浏览器和模型可分别覆盖默认线路。线路检测借助可用的运行中实例；默认向 ipify 请求出口地址，可用 `CK_CLOUD_PROBE_URL` 指定自己的纯文本 IP 或 JSON `{"ip":"…"}` 服务。代理地址中的 `localhost` 指助手自身。拥有终端权限的用户可读取注入本实例的凭据，不要向其分配不可共享的凭据。
- `manager-data` 持久化平台身份、实例映射和线路，`ck-data-<实例 ID>` 保存各自的 `/data`。备份时两部分都要保留。管理中心重启需要重新登录，不会停止独立容器；`compose down` 也不停止这些实例。请先在面板处理实例，不要直接清理卷。
- 升级时重新构建镜像并更新管理中心。实例「重启」沿用原镜像；「移除容器」后「启动」会使用当前镜像和原数据卷。**销毁数据不可撤销。**

## 云端工作区与环境

- 新实例没有当前项目时，使用 `/data/workspace`。管理中心的「我的文件」和助手顶部的同名入口打开同一个面板；支持输入实例内的绝对路径。快捷目录包括工作区、`/data/uploads`、`/data/downloads`、`/data/outputs` 和 `/data/home`。旧版 `~/Downloads` 的内容保留原位。只有 `/data` 下的数据随卷保留。
- 「新建项目」只需输入名称，自动在「我的文件 → 我的项目」（`/data/projects`）下建独立目录。重名时目录追加 ` (1)`、` (2)`，不覆盖原文件。高级选项可更改保存位置、使用已有目录或从 Git 克隆。已有项目不迁移，改显示名不改目录名。
- 后续通过「编辑项目 → 添加文件夹」追加目录。选择器默认进入主目录，新建子文件夹后会自动勾选，确认选择并保存项目即可。也可以选择其他位置的已有目录作为附加目录，原文件不会被移动。取消编辑不会删除已手动创建的文件夹。
- 上传文件或文件夹到当前路径，重名文件自动编号；文件夹按文件逐个传输，不含空目录，中途取消不会回滚已完成的文件。可下载整个目录为 ZIP，或在「更多」中压缩、解压、复制路径。ZIP 不跟随目录内的软链接，不用于系统备份。传输不经过聊天附件；反代需允许预期的上传体积、响应时长和流式转发。
- 内置浏览器下载自动保存到 `/data/downloads`，在面板中查看近期进度和实际路径；重启后文件保留，进度记录不保留。通过助手网页发起的选文件、选项目目录和另存为，选择的是**服务器路径**。本机文件可先上传再选择。第三方程序自带的图形窗口不在接管范围内。
- 通用 Python 虚拟环境在 `/data/env/python`，使用 `python -m pip install` 或 `uv pip install`；项目可另设 `.venv`。Python 次版本不兼容时保留旧目录，改用 `python-主.次` 环境，按项目依赖清单重新安装。`npm install -g` 使用 `/data/env/node`，个人命令可放 `/data/env/bin`。容器仍以非 root 运行。
- 「环境诊断」查看实际工具版本、目录可写性、实例卷分类占用及所在磁盘可用空间，复制结果不含变量值。手动清理仅针对 `/data/cache` 内的 npm `_cacache`、pip 和 uv 缓存，安装依赖期间不要清理。时区和自定义变量在 `/data/cloud-env.json`，双方共管，最后保存生效，**手动重启后加载**；不要保存不能与实例使用者共享的凭据。

## 离线备份与迁移

适用于默认 `ck-cloud` Compose 项目。管理员在主机使用 Python 3 和 Docker CLI，源端、目标端都需已构建管理镜像。备份包含平台账号、线路、所有实例的完整数据卷及敏感凭据，不含镜像、宿主机反代或容器可写层。仅恢复可信备份，保存在仓库外。下述恢复命令创建普通命名卷；若要保留外置盘映射，请在停机后直接复制 `manager/` 和 `instances/`（保留权限与符号链接），在空白主机按映射模式部署。

1. 先在管理中心停止全部实例，再运行 `docker compose -f docker/compose.yaml stop manager`。备份期间保持停机。
2. `python3 docker/backup.py backup /备份路径/新目录`。完成后将整个目录含 `sha256.json` 复制到目标主机。若只做备份，可重新启动原管理中心和实例。
3. 在目标主机准备好同版镜像和 Compose 环境变量，**首次启动前**运行 `python3 docker/backup.py restore /备份路径/新目录`。工具先校验清单及所有归档，不覆盖同名卷。恢复中断时新卷保留，需核对后处理。
4. `docker compose -f docker/compose.yaml up -d manager`，用原账号登录，逐个启动并检查实例。迁移时避免两端同时执行定时任务。跨架构时需重装平台相关依赖，站点登录可能需要重新验证。
