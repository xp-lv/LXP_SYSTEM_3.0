# ============================================================
# lxp-system · Dockerfile（多阶段构建）
#
# 阶段 1（builder）：安装依赖 + 跑测试
# 阶段 2（runtime）：只复制运行所需文件，最终镜像 ~80MB
#
# 构建：  docker build -t lxp-system:latest -f deploy/Dockerfile .
# 运行：  docker run -p 8080:8080 -e TOKEN=你的密码 \
#           -v lxp-data:/app/data -v lxp-backup:/app/backup -e BACKUP_DIR=/app/backup lxp-system
# 注意：docker run 手建的卷名（lxp-data / lxp-backup）与 compose 项目卷名
#       （deploy_lxp-data / deploy_lxp-backup）不同；生产请用 deploy/docker-compose.yml。
# ============================================================

# ── 阶段 1：构建 & 测试 ──
FROM node:22-alpine AS builder

WORKDIR /build

# 先复制 package 文件（利用 Docker 层缓存）
COPY app/package.json app/package-lock.json ./
RUN npm ci --production

# 复制源码
COPY app/ .
COPY ez-tree/ /ez-tree/
# 切片 4 测试/CLI 子进程需要从 /tools、/deploy 相对导入 ../app/...（builder 阶段映射）
COPY app/ /app/
COPY tools/ /tools/
COPY deploy/ /deploy/

# 跑测试（测试不通过则构建失败）
RUN node tests/run.mjs && node tests/check.mjs

# ── 阶段 2：运行时 ──
FROM node:22-alpine

LABEL maintainer="lxp-system"
LABEL description="任务树管理系统（单用户·多设备）"

# 安全：不用 root 运行
RUN addgroup -S app && adduser -S app -G app

WORKDIR /app

# 只复制运行所需的文件（不含 tests、node_modules 缓存）
COPY --from=builder /build/node_modules ./node_modules
COPY --from=builder /build/src ./src
COPY --from=builder /build/vendor ./vendor
COPY --from=builder /build/index.html ./index.html
COPY --from=builder /build/reader.html ./reader.html
COPY --from=builder /build/server.js ./server.js
COPY --from=builder /build/attachments-store.js ./attachments-store.js
COPY --from=builder /build/paper-library-store.js ./paper-library-store.js
COPY --from=builder /build/backup-retention.js ./backup-retention.js
COPY --from=builder /build/paper-metadata.js ./paper-metadata.js
COPY --from=builder /build/paper-search-index.js ./paper-search-index.js
COPY --from=builder /build/paper-zip.js ./paper-zip.js
COPY --from=builder /build/paper-pdf-text.js ./paper-pdf-text.js
COPY --from=builder /build/paper-events.js ./paper-events.js
COPY --from=builder /build/paper-context-store.js ./paper-context-store.js
COPY --from=builder /build/quota-provider.js ./quota-provider.js
COPY --from=builder /build/paper-migration.js ./paper-migration.js
COPY --from=builder /build/paper-reanchor.js ./paper-reanchor.js
COPY --from=builder /build/paper-transfer.js ./paper-transfer.js
COPY --from=builder /build/paper-schema-migrate.js ./paper-schema-migrate.js
COPY --from=builder /build/backup-manifest.js ./backup-manifest.js
COPY --from=builder /build/package.json ./package.json

# ez-tree 依赖（eztree.js 通过相对路径引用）
COPY --from=builder /ez-tree /ez-tree

# 数据持久化目录：
#   /app/data                  任务树/附件/交付物（compose 挂 deploy_lxp-data）
#   /app/data/paper-library   文献库（落在 deploy_lxp-data 卷内；镜像内预建并 chown 给 app，空卷首次挂载继承属主）
#   /app/backup               滚动/全量备份（compose 挂 deploy_lxp-backup；不预建则 app 用户写不进去）
# 注意：命名卷只在「首次创建且为空」时继承镜像里的属主。从旧镜像升级已有卷（旧镜像没有 /app/backup）时，
#       deploy_lxp-backup 可能是 root:root，app 用户不可写；升级后按 部署方案.md「升级已有部署」做一次 chown。
RUN mkdir -p /app/data /app/data/paper-library /app/backup && chown -R app:app /app

USER app

EXPOSE 8080

ENV NODE_ENV=production
ENV PORT=8080
ENV PAPER_LIBRARY_ROOT=/app/data/paper-library

# /api/health 始终返回 200，ok 取决于 DATA_DIR 可写且 attachments 清单可读，所以直接校验 JSON 的 "ok":true；
# 再确认文献库根与备份目录对 app 用户可写（目录不存在/属主不对时 test -w 失败）。
HEALTHCHECK --interval=30s --timeout=3s --retries=3 \
  CMD wget -q -O - http://localhost:8080/api/health | grep -q '"ok":true' && test -w "$PAPER_LIBRARY_ROOT" && test -w "${BACKUP_DIR:-/app/backup}" || exit 1

CMD ["node", "server.js"]
