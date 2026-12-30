#!/bin/bash
set -eu

: "${CK_CLOUD_SECRET:?缺少 CK_CLOUD_SECRET}"
(
    umask 077
    secret=$(mktemp /data/.cloud-secret.XXXXXX)
    printf '%s' "$CK_CLOUD_SECRET" > "$secret"
    mv -fT "$secret" /data/.cloud-secret
)
mkdir -p "$HOME/Downloads" "$XDG_CONFIG_HOME" "$PI_DESKTOP_DATA_DIR" /data/workspace /data/projects /data/uploads /data/downloads /data/outputs

# 按 NUL 分隔读取受控环境并逐项 export，绝不 source/eval 用户配置；初始化失败也不阻断启动。
while IFS= read -r -d '' assignment; do
    case "$assignment" in
        *=*) export "$assignment" || printf '%s\n' '[cloud-env] 跳过无效环境变量' >&2 ;;
    esac
done < <(/usr/local/bin/node /opt/cloud/startup.mjs || true)
# Xvfb 就绪后才写入显示号；exec 让 tini 直接向 Electron 转发停止信号。
read -r display < <(exec Xvfb -displayfd 1 -screen 0 1920x1080x24 -nolisten tcp)
export DISPLAY=":$display"
exec "$@"
