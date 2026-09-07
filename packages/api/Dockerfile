# packages/api/Dockerfile —— @dlc/api 控制面（Fastify）
# 构建上下文 = 仓库根（sdlc-platform），dockerfile 由 deploy/docker-compose.scale.yml 指定
FROM node:24-slim

WORKDIR /app
COPY . .

RUN npm install -g pnpm@8.15.9 \
 && pnpm install --frozen-lockfile \
 && pnpm exec turbo run build --filter=@dlc/api...

WORKDIR /app/packages/api
ENV NODE_ENV=production
EXPOSE 3000
CMD ["node", "dist/server.js"]
