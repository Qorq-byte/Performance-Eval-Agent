#!/bin/sh
set -eu

# 探测和应用使用同一配置。单独运行镜像时沿用原 MySQL 服务名。
export MYSQL_HOST="${MYSQL_HOST:-mysql}"
python -m backend.wait_for_services
exec "$@"
