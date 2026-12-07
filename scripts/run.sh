#!/usr/bin/env bash
# 春科数据标注平台启动脚本
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
# 加载本地环境变量与虚拟支付配置
if [ -f .env ]; then
  set -a
  source .env
  set +a
fi
if [ -f xr-payment-config.sh ]; then
  source xr-payment-config.sh
fi
exec .venv/bin/uvicorn app.main:app --host 127.0.0.1 --port 8100 --workers 1
