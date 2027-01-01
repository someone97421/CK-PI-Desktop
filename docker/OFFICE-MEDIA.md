# Cloud 公共依赖：办公与媒体

新机器要复用整套环境，先导入 [管理中心清单](dependencies-office-media.json)，再单独接入 [FFmpeg 与 FFprobe](#ffmpeg-与-ffprobe)。只需要部分能力时，按下表挑选。无需常驻媒体服务、桌面环境或本地 AI 模型。

基线：2027-01-01，Cloud 无头镜像 `20270101-162634`，公共库 `v7a79a2ebe104`。实测环境为 Linux AMD64、Python 3.11、Node.js 24.24.0（ABI 137）。61 个 Python、14 个 Node 直接依赖，含间接依赖共 381 条安装记录。公共卷实占约 1.8 GiB，含约 344 MiB 媒体工具；构建缓存和保留旧版本另计。

## 新机器如何复用

1. 按 [公共依赖部署说明](README.md#公共依赖管理员)接好共享卷。管理中心写入整个卷，助手只读挂载 `public` 子目录。旧容器若未挂载，先保留数据重建。
2. 管理员打开 **公共依赖 → 编辑构建清单 → 添加文件**，单独选择 `dependencies-office-media.json`，确认替换当前草稿。保留 `dependencies-` 文件名前缀。文件包含 `requirements.lock`、`package.json`、`package-lock.json`，不含二进制文件，也不是离线安装包。
3. 在目标机器上构建，核对日志和包清单后发布。每次构建都是完整版本，不会与已有公共库自动合并。等任务结束后重启实例，或等下次休眠唤醒，再用「环境诊断」确认加载版本和依赖来源。
4. 换 CPU 架构、Python 次版本或 Node ABI 时，不直接复制已安装目录。先在目标平台试构建；锁定版本没有对应产物时，按下表重新解析兼容版本，验证后另存新锁。不要将本次 AMD64 测试结果当作 ARM64 验收。

## 直接依赖清单

表中为安装名，精确版本以 JSON 快照为准。项目独立环境和实例私有包仍可单独维护。

| 用途 | Python | Node.js |
|---|---|---|
| Excel、Word、PPT、文档模板 | `openpyxl` `xlsxwriter` `python-calamine` `python-docx` `python-pptx` `mammoth` `docxtpl` | `exceljs` `docx` `pptxgenjs` |
| PDF 生成、拆合、表格提取、渲染 | `pypdf` `pdfplumber` `pypdfium2` `reportlab` `img2pdf` | `pdf-lib` |
| 数据分析、SQL、图表 | `numpy` `pandas` `matplotlib` `seaborn` `plotly` `duckdb` `adbc-driver-manager` `tabulate` | `echarts` |
| 图片、HEIC、矢量图、字体、条码 | `pillow` `pillow-heif` `opencv-python-headless` `imageio` `qrcode` `python-barcode` `piexif` `imagehash` `svgwrite` `fonttools` | `sharp` `@resvg/resvg-js` |
| 音视频、镜头检测、字幕 | `imageio-ffmpeg` `av` `moviepy` `soundfile` `mutagen` `pysubs2` `srt` `scenedetect-headless` | `music-metadata` |
| 网络、网页解析、Markdown | `requests` `httpx` `aiohttp` `beautifulsoup4` `lxml` `markdownify` `markdown` `trafilatura` `feedparser` | `cheerio` `marked` |
| 压缩、编码、配置、模板、通用工具 | `py7zr` `pyzipper` `charset-normalizer` `pyyaml` `python-dotenv` `python-dateutil` `rapidfuzz` `jinja2` `rich` `tqdm` | `jszip` `yaml` `iconv-lite` `fast-xml-parser` |
| 分词、拼音、简繁及数字转换 | `jieba` `pypinyin` `opencc-python-reimplemented` `cn2an` | — |

**重新选版本时保留的兼容经验：**

- `moviepy==2.2.1`、`pillow==11.3.0`、`pillow-heif==1.8.0` 已一起验证。无约束解析曾把 MoviePy 降到 1.x。镜头检测选 `scenedetect-headless`，与无界面 OpenCV 共用 `cv2`。
- `duckdb==2.0.1` 的 ADBC 入口加载需要 `adbc-driver-manager`，本次使用 `1.13.0`。这是原 74 项外补充的第 75 项。
- ExcelJS 间接使用的 `crc-32` 放在 `crc32-stream` 的嵌套依赖中。若重新生成 npm 锁后变成顶层包，构建器可能因 `node --check` 不识别 `crc32.njs` 而失败。优先复用快照里的 npm 锁。

## FFmpeg 与 FFprobe

两条命令独立于 Python/npm 版本维护。`imageio-ffmpeg` 不能代替这一步。原部署使用同一份 **Linux x86-64 GPL 静态构建**，来源为 `FFmpeg-Builds/FFmpeg-Builds` 的 GitHub Releases：

- 发布标签：`autobuild-2026-12-31-12-43`
- 压缩包：`ffmpeg-n9.1-70-g8012bd6348-linux64-gpl-9.1.tar.xz`
- 压缩包 SHA-256：`ccf33a202987e869a76ae369baf12e5d98d4f585086f460f8980ce51e51e9943`

1. 选择匹配目标架构的归档并核验该归档的摘要。以上摘要只适用于这个文件；若历史构建已下架或目标是 ARM64，改选可用的同架构构建并重新记录版本和校验值。
2. 在公共卷 `ck-cloud_shared-deps` 的 `public/media/<版本目录>/` 保留 `bin/ffmpeg`、`bin/ffprobe`、许可证、来源和校验记录。确保非 root 用户可进入目录、执行文件。用相对软链接 `public/media/current → <版本目录>` 同时切换两条命令，旧目录留作回退。
3. 在每个目标实例的持久目录 `/data/env/bin/` 建立 `ffmpeg` 和 `ffprobe` 两个软链接，分别指向容器内的 `/opt/ck-shared/media/current/bin/ffmpeg` 和 `/opt/ck-shared/media/current/bin/ffprobe`。先检查同名私有工具，不覆盖。不要指向 NAS 宿主机的绝对路径。
4. 本次发布目录的 `python/bin/` 也设了这两个链接，方便使用此版本的新实例。**导入 JSON 或重建依赖不会还原手工链接**；新部署和新实例要检查命令是否在 PATH 中。更新媒体工具只切换 `media/current`，取消发布 Python/npm 库也不会自动移除实例自己的链接。

## 最小验收

在助手终端执行 `python -m pip check`、`node -p "require.resolve('exceljs')"`、`ffmpeg -version` 和 `ffprobe -version`。再用临时文件验证一次中文 Office 文档读写、PDF 渲染和 HEIC 转换。以下命令用测试画面和静音音轨检查 H.264、AAC 编码与探测，不需要用户素材：

```bash
(
  set -eu
  work=$(mktemp -d)
  trap 'rm -rf -- "$work"' EXIT
  ffmpeg -nostdin -v error -f lavfi -i testsrc2=size=320x180:rate=10 \
    -f lavfi -i anullsrc=sample_rate=44100:channel_layout=stereo \
    -t 1 -c:v libx264 -threads 2 -pix_fmt yuv420p -c:a aac "$work/test.mp4"
  ffprobe -v error -show_entries stream=codec_name,width,height \
    -show_entries format=duration -of compact "$work/test.mp4"
)
```

预期输出包含 `h264`、`320×180`、`aac` 和约 1 秒时长。后续更新这套参考环境时，重新从已验收的公共版本导出 JSON，并同步更新本文的直接依赖、兼容说明或媒体工具来源。
