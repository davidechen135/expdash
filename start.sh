#!/usr/bin/env bash
# expdash 启动脚本
#   ./start.sh            开发模式：后端 :8787 + 前端热更新 :5173（打开 http://localhost:5173）
#   ./start.sh --prod     单进程模式：构建前端后由后端统一提供（打开 http://localhost:8787）
#   ./start.sh --mock     使用演示数据，不连接任何服务器（可与 --prod 组合）
#   ./start.sh --port N   后端端口（默认 8787）
set -euo pipefail
cd "$(dirname "$0")"
ROOT=$PWD

MODE=dev
PORT=8787
while [[ $# -gt 0 ]]; do
  case "$1" in
    --prod) MODE=prod ;;
    --mock) export EXPDASH_MOCK=1 ;;
    --port) PORT="$2"; shift ;;
    -h|--help) sed -n '2,6p' "$0"; exit 0 ;;
    *) echo "未知参数: $1" >&2; exit 1 ;;
  esac
  shift
done

# --- 配置文件 --------------------------------------------------------------
if [[ -z "${EXPDASH_MOCK:-}" && -z "${EXPDASH_CONFIG:-}" && ! -f config.yaml ]]; then
  echo "[expdash] 还没有 config.yaml。"
  echo "  先看演示：./start.sh --mock"
  echo "  接入自己的服务器：cp config.example.yaml config.yaml，按注释修改后再运行 ./start.sh"
  exit 1
fi

# --- 首次运行时安装依赖 ---------------------------------------------------
if [[ ! -x backend/.venv/bin/python ]]; then
  echo "[expdash] 创建后端虚拟环境…"
  if command -v uv >/dev/null; then
    uv venv -q backend/.venv --python 3.12
    uv pip install -q --python backend/.venv/bin/python -r backend/requirements.txt
  else
    python3 -m venv backend/.venv
    backend/.venv/bin/pip install -q -r backend/requirements.txt
  fi
fi
if [[ ! -d frontend/node_modules ]]; then
  echo "[expdash] 安装前端依赖…"
  (cd frontend && npm install --silent)
fi

export EXPDASH_PORT=$PORT
BACKEND=(backend/.venv/bin/python -m uvicorn app.main:app --app-dir backend --host 127.0.0.1 --port "$PORT")

if [[ $MODE == prod ]]; then
  echo "[expdash] 构建前端…"
  (cd frontend && npx vite build --logLevel warn)
  echo "[expdash] 打开 http://localhost:$PORT"
  exec "${BACKEND[@]}"
fi

# dev: 两个进程，Ctrl-C 一起退出
"${BACKEND[@]}" &
BPID=$!
trap 'kill $BPID 2>/dev/null; wait $BPID 2>/dev/null' EXIT INT TERM
echo "[expdash] 后端 http://127.0.0.1:$PORT  前端 http://localhost:5173"
cd frontend && EXPDASH_API_PORT=$PORT npx vite
