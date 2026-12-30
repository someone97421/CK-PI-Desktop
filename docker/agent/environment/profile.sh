# Bash login shell 会由 /etc/profile 重置 PATH；只按纯文本读取受管 PATH，绝不执行用户内容。
if [ -r /data/env/path ]; then
    IFS= read -r PATH < /data/env/path || true
else
    PATH="/data/env/bin:/data/env/node/bin:${PATH}"
fi
if [ -n "${PATH:-}" ]; then
    export PATH
fi
