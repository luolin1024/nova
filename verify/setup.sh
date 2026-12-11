#!/usr/bin/env bash
# 准备真实窗口验证的隔离环境（不触碰主检出、不占 9333）
set -e
cd "$(dirname "$0")/.."
ROOT="$PWD"
RUN="$ROOT/verify/run"
rm -rf "$RUN"
mkdir -p "$RUN/home" "$RUN/userdata" "$RUN/vault"
# 模拟首启「示例库」选项的动作：把随包资源复制到可写目录再打开
cp -r "$ROOT/app/src-tauri/resources/sample-library" "$RUN/vault/sample-library"
V=wx"${RUN//\\//}/vault/sample-library"
V=$(cygpath -m "$RUN/vault/sample-library" 2>/dev/null || echo "$RUN/vault/sample-library")
cat > "$RUN/home/settings.json" <<EOF
{"last_vault": "$V", "recent_vaults": ["$V"], "theme": "light"}
EOF
cat > "$RUN/home/ai.json" <<EOF
{"base_url": "http://127.0.0.1:18081/v1", "chat_model": "mock-chat", "embed_model": "mock-embed", "offline": false}
EOF
echo "vault=$V"
ls "$RUN/home"
