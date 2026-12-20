"""容器启动前检查配置并有限等待依赖，不建表或读取业务数据。"""
from __future__ import annotations

import os
import time

from backend import diagnostics


def wait_until_ready(name, probe, attempts=30):
    for attempt in range(1, attempts + 1):
        try:
            probe()
        except Exception as exc:
            # 部分驱动错误会包含地址、账号或 URI。仅在 stderr / 容器日志输出错误类型。
            print(f"{name} 尚未就绪（{type(exc).__name__}，第 {attempt}/{attempts} 次）", flush=True)
            if attempt < attempts:
                time.sleep(2)
        else:
            return True
    print(f"{name} 连接检查失败，已停止启动，请检查网络与服务配置。", flush=True)
    return False


def check_mysql():
    import pymysql
    from backend.config import settings

    connection = pymysql.connect(
        host=settings.MYSQL_HOST, port=settings.MYSQL_PORT,
        user=settings.MYSQL_USER, password=settings.MYSQL_PASSWORD,
        database=settings.MYSQL_DATABASE, connect_timeout=3, read_timeout=3, write_timeout=3,
    )
    connection.close()


def check_redis():
    import redis

    with redis.from_url(os.environ["REDIS_URL"], socket_connect_timeout=3, socket_timeout=3) as client:
        client.ping()


def main():
    if diagnostics.main([]) or not wait_until_ready("MySQL", check_mysql):
        return 1
    if os.environ.get("REDIS_URL") and not wait_until_ready("Redis", check_redis):
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
