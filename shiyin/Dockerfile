# 154 拉不到 Docker Hub，构建时传 --build-arg REGISTRY_PREFIX=docker.m.daocloud.io/
ARG REGISTRY_PREFIX=
ARG NODE_IMAGE=node:26-alpine

FROM ${REGISTRY_PREFIX}${NODE_IMAGE} AS build
ARG NPM_REGISTRY=https://registry.npmmirror.com
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/server/package.json packages/server/
COPY packages/web/package.json packages/web/
RUN npm ci --registry=${NPM_REGISTRY} --no-audit --no-fund
COPY tsconfig.base.json ./
COPY packages ./packages
RUN npm run build

FROM ${REGISTRY_PREFIX}${NODE_IMAGE} AS runtime
ARG NPM_REGISTRY=https://registry.npmmirror.com
ENV NODE_ENV=production PORT=8080 DATA_DIR=/data WEB_DIST=/app/web
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/server/package.json packages/server/
COPY packages/web/package.json packages/web/
RUN npm ci --omit=dev --workspace=@shiyin/server --registry=${NPM_REGISTRY} --no-audit --no-fund \
 && npm cache clean --force
# 服务端放回 packages/server/dist：依赖有版本冲突时（如 exceljs 要 archiver 5、服务端要 archiver 8），
# npm 把服务端要的版本装在 packages/server/node_modules，必须从这个目录下运行才能找到
COPY --from=build /app/packages/server/dist ./packages/server/dist
COPY --from=build /app/packages/web/dist ./web
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:8080/api/health || exit 1
CMD ["node", "packages/server/dist/index.mjs"]
