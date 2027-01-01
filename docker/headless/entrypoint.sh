#!/bin/bash
set -eu

: "${CK_CLOUD_SECRET:?缺少 CK_CLOUD_SECRET}"
(
    umask 077
    secret=$(mktemp /data/.cloud-secret.XXXXXX)
    printf '%s' "$CK_CLOUD_SECRET" > "$secret"
    mv -fT "$secret" /data/.cloud-secret
)
unset CK_CLOUD_SECRET
mkdir -p "$HOME/Downloads" "$XDG_CONFIG_HOME" "$PI_DESKTOP_DATA_DIR" /data/workspace /data/projects /data/uploads /data/downloads /data/outputs

# 沿用实例环境初始化；用户配置只按 NUL 分隔赋值，不作为脚本执行。
while IFS= read -r -d '' assignment; do
    case "$assignment" in
        *=*) export "$assignment" || printf '%s\n' '[cloud-env] 跳过无效环境变量' >&2 ;;
    esac
done < <(/usr/local/bin/node /opt/agent/docker/agent/environment/startup.mjs || true)
exec "$@"
