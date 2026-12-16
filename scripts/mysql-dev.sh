#!/usr/bin/env bash
# 工作区内的开发用 MySQL 8（端口 3307，不影响系统 3306 的 MySQL）。
# 用法: ./scripts/mysql-dev.sh start|stop|status|cli
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
MYSQL_DIR="$ROOT/.mysql"
BASE="$MYSQL_DIR/mysql-8.0.40-macos14-arm64"
SOCK="$MYSQL_DIR/run/mysql.sock"
PIDFILE="$MYSQL_DIR/run/mysqld.pid"

case "${1:-status}" in
  start)
    mkdir -p "$MYSQL_DIR/run" "$MYSQL_DIR/log"
    if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then
      echo "already running (pid $(cat "$PIDFILE"))"
      exit 0
    fi
    nohup "$BASE/bin/mysqld" --no-defaults \
      --basedir="$BASE" --datadir="$MYSQL_DIR/data" \
      --socket="$SOCK" --pid-file="$PIDFILE" \
      --log-error="$MYSQL_DIR/log/mysqld.log" \
      --bind-address=127.0.0.1 --port=3307 \
      --mysqlx=0 --lower-case-table-names=2 \
      --character-set-server=utf8mb4 --collation-server=utf8mb4_0900_ai_ci \
      >/dev/null 2>&1 &
    for _ in $(seq 1 30); do
      if "$BASE/bin/mysqladmin" --no-defaults -uroot --socket="$SOCK" ping 2>/dev/null | grep -q alive; then
        echo "mysql started on 127.0.0.1:3307"
        exit 0
      fi
      sleep 1
    done
    echo "mysql failed to start; see $MYSQL_DIR/log/mysqld.log" >&2
    exit 1
    ;;
  stop)
    "$BASE/bin/mysqladmin" --no-defaults -uroot --socket="$SOCK" shutdown
    echo "mysql stopped"
    ;;
  status)
    "$BASE/bin/mysqladmin" --no-defaults -uroot --socket="$SOCK" ping
    ;;
  cli)
    "$BASE/bin/mysql" --no-defaults -utodo -ptodo_dev_pass -h127.0.0.1 -P3307 todo_sync
    ;;
  *)
    echo "usage: $0 start|stop|status|cli" >&2
    exit 1
    ;;
esac
