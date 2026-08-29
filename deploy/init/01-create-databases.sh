#!/bin/bash
# Postgres 首次初始化：创建 4 个业务库。
#   temporal            —— Temporal 主库
#   temporal_visibility —— Temporal 可见性库
#   langfuse            —— 观测（后置接入，库先建好）
#   dlc                 —— 自研业务库（读模型/审计/配置，MVP 内存实现待迁移）
set -e
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres <<-EOSQL
  CREATE DATABASE temporal;
  CREATE DATABASE temporal_visibility;
  CREATE DATABASE langfuse;
  CREATE DATABASE dlc;
EOSQL
