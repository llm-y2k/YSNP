# syntax=docker/dockerfile:1

# ── 依赖层：仅安装生产依赖 ────────────────────────────
FROM node:24-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# ── 运行层 ────────────────────────────────────────────
FROM node:24-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    PORT=3000 \
    DB_DRIVER=sqlite \
    SQLITE_PATH=/app/data/ysnp.db \
    UPLOAD_DIR=/app/data/uploads

COPY --from=deps /app/node_modules ./node_modules
COPY package.json server.js ./
COPY src ./src
COPY prototype ./prototype
COPY docs ./docs

# data 为运行时状态，由卷挂载；预建目录并把属主交给非 root 用户
RUN mkdir -p /app/data/uploads && chown -R node:node /app/data
VOLUME ["/app/data"]

EXPOSE 3000
USER node

# 必填密钥不在镜像内固化，运行时通过 --env-file 或编排工具注入：
#   JWT_SECRET、LLM_ENCRYPTION_KEY
# 首个学校与平台管理员：空卷首启后打开 /setup 引导页创建，口令不经过环境变量；
#   无人值守场景改用 SEED_ADMIN_PASSWORD（会同时建 DEMO 演示学校与 T001 演示教师），
#   公网可达部署另设 SETUP_TOKEN 防止他人抢注管理员。
# PostgreSQL 模式另需 PG_HOST/PG_PORT/PG_USER/PG_PASSWORD/PG_DATABASE
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
