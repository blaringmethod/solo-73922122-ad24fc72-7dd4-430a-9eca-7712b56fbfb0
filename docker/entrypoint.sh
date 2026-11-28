#!/bin/sh
set -e

# 首次启动自动初始化展品与第 1 版上架数据；重复执行会自动跳过。
python -m tools.seed

exec gunicorn \
    --bind 0.0.0.0:8000 \
    --workers 1 \
    --threads 8 \
    --timeout 60 \
    "app.app:create_app()"
