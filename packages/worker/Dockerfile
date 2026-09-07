# packages/worker/Dockerfile —— @dlc/worker（Temporal worker，无 HTTP 端口）
# 构建上下文 = 仓库根（sdlc-platform），dockerfile 由 deploy/docker-compose.scale.yml 指定
FROM node:24-slim

WORKDIR /app
COPY . .

RUN npm install -g pnpm@8.15.9 \
 && pnpm install --frozen-lockfile \
 && pnpm exec turbo run build --filter=@dlc/worker...

WORKDIR /app/packages/worker
ENV NODE_ENV=production
CMD ["node", "dist/server.js"]
